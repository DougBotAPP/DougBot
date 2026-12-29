import { GIF_ID_PATTERN, type GifProvider, type PubSub } from "@dougbot/adapters";
import {
  and,
  asc,
  type Database,
  desc,
  type Executor,
  eq,
  gt,
  gte,
  inArray,
  isNull,
  lt,
  ne,
  or,
  rowsOf,
  type SQL,
  schema,
  sql,
} from "@dougbot/db";
import { mentionsEveryone } from "@dougbot/i18n/everyone";
import { withoutStrayDirectives } from "@dougbot/ui/answer/cards";
import { CHANNEL_REF } from "@dougbot/ui/channel-refs";
import { clipWhole } from "@dougbot/ui/clip";
import { plainLine } from "@dougbot/ui/markdown";
import { withoutQuotes } from "@dougbot/ui/quote";
import { type AgentActionView, actionView } from "./agent-actions";
import { currentHandles } from "./agents";
import { withDeletedArtifacts } from "./artifacts";
import { audienceSql, messageAudienceSql, notifyBlocked, workingsOpenSql } from "./audience";
import { assertNoBlockInDm } from "./block-checks";
import {
  caches,
  cachesEnabled,
  invalidateChannelLatest,
  markOrgResource,
  markRunsStarted,
  rememberChannelLatestOrg,
} from "./cache";
import { resolveChannelLead } from "./channel-lead";
import { postRefusal, requireChannelAccess } from "./channels";
import { cleanGoogleFileRef, type OpenGoogleFileInput } from "./connectors/google-doc-ref";
import { localDesktopCommand } from "./desktop/spoken-control";
import { ConflictError, NotFoundError, ValidationError } from "./errors";
import {
  type DecidedBy,
  decidedByOf,
  MENTION_NEEDED,
  publishChannelEvent,
  publishMessageCreated,
  publishUserEvent,
} from "./events";
import { withOwnFileLinks } from "./file-links";
import { pictureSize } from "./image-size";
import {
  appAuthorOf,
  authorIdOf,
  INTEGRATION_DELIVERY_ATTEMPTS,
  INTEGRATION_DELIVERY_JOB,
} from "./integrations/author";
import { type EveryoneAnswer, everyoneShape, type Judge, personMentionAddressees } from "./judge";
import { isLearnedLine, isMemoryReviewLine } from "./learned-words";
import { PLATFORM_CAP } from "./limits";
import { OPEN_COMMENT } from "./live/comments";
import { admitFileAgents, type LiveAskSelection, type LiveRef, liveRefFor, liveRefOf } from "./live/conversation";
import { isMediaAfterReply, isStickerMood, type MessageMedia, mediaOf, mediaSettings, type StickerMood } from "./media";
import type { MessageMemory } from "./message-memories";
import {
  DEFAULT_PARTITION_MARGIN_MS,
  type MessagePartitionBounds,
  messagePartitionBounds,
  messagesCreatedAtIn,
  messagesCreatedAtSql,
} from "./message-partition";
import { readableBody, voiceOf } from "./message-preview";
import { isAutoMovedWork, quietNoticeSql, silentAutoWorkSql } from "./notices";
import { can } from "./organizations";
import { cleanPageRef, type PageRefInput } from "./page-ref";
import { maySql } from "./permissions";
import { takeOpenedSession } from "./person-browser/sessions";
import { afterReplyAnswered } from "./questions";
import { generationHint, isQuickAck } from "./quick-ack";
import { rightHandReaches } from "./right-hand";
import {
  inChannelRun,
  inCurrentSession,
  isPanelSession,
  joinsRun,
  repliesInThreadSql,
  waitsOnUsage,
  workKeepsThread,
  workTakesPersonMessage,
} from "./run-scope";
import {
  computerWaitSql,
  KEPT_ON_HOLD,
  NO_AI,
  outageParkedSql,
  outageQuotaSql,
  passedSql,
  runErrorDetail,
  usageWaitSql,
} from "./runs";
import { cleanScreenRef, type ScreenRefInput } from "./screen-ref";
import { accountInUse, closedRefusal } from "./standing";
import { afterSteered } from "./steering";
import {
  admitTaskAgents,
  conversationReaderSql,
  fileConversationReaderSql,
  taskAgentSql,
  taskReaderSql,
} from "./task-access";
import { verifyDelivery } from "./verify-delivery";
import { WEB_USAGE_PROVIDER } from "./web-tools";
import { syncWikiLinks, withWikiLinks } from "./wiki-links";
import { type WorkView, workViews } from "./works";

export { stopChecksSettled } from "./steering";

const { messages, agents, channelMembers, channels, agentRuns, outbox, agentQuestions, threads, organizationSettings } =
  schema;

export type Message = typeof messages.$inferSelect;

/**
 * The longest message, in characters. The whole text is indexed for search as one `tsvector`, which Postgres caps at
 * 1 MB: 100,000 characters of short distinct words stay near 0.6 MB. Longer texts go as a file.
 * Mirrored in packages/client/src/lib/message-length.ts.
 */
export const MAX_MESSAGE_LENGTH = 100_000;

export interface MessageView {
  id: string;
  channelId: string;
  threadId: string | null;
  /** An app's id is its `meta.app.id` (ADR 0251): its name, color and sender are in `meta.app`. */
  author: { type: "person" | "agent" | "app"; id: string | null };
  body: string;
  mentionedAgentIds: string[];
  /** People mentioned by handle (`@ana`) who are in the channel. */
  mentionedUserIds: string[];
  agentRunId: string | null;
  /** Structured attachments: `{ approvalId }`, `{ memoryUpdates }`, `{ clientId }`. */
  meta: Record<string, unknown>;
  /** The sender's own id for the optimistic copy (echoed back). */
  clientId: string | null;
  /** Which agents saw it and which answered (in message lists; no router scores). */
  receipts?: Receipts;
  /** Agent messages in lists: model, tokens and cost of the run that wrote it. */
  usage?: MessageUsage;
  /** Only in the sender's own POST response: agents that won't answer them, and why (never stored). */
  notices?: { agentId: string; text: string; code?: string; params?: Record<string, unknown> }[];
  /** Top-level messages with `include=replies`: thread summary and the latest replies. */
  replies?: { count: number; lastAt: string | null; latest: MessageView[] };
  /** In message lists: reactions (`+1`/`-1` or an emoji) and who reacted. */
  reactions?: ReactionCount[];
  /** People's messages: what agents saved to memory from them (the memory mark). */
  memories?: MessageMemory[];
  /** In message lists: `true` when pinned in its channel (absent: not pinned); live via `message.pinned`/`message.unpinned`. */
  pinned?: boolean;
  /**
   * Agents' messages in lists: the changes the agent made with it, as
   * receipts with Undo (ADR 0037 round 2); live via `message.actions`.
   */
  actions?: AgentActionView[];
  /** On a long work's anchor (`meta.longWork`, ADR 0121): its line, live via `agent.work`. */
  longWork?: WorkView;
  /** `meta.liveRef` as the chat reads it (ADR 0199): the live file the message is about and what was selected in it. */
  liveRef?: LiveRef;
  createdAt: string;
}

export interface ReactionCount {
  reaction: string;
  /** People and agents together. */
  count: number;
  /** People who reacted. */
  userIds: string[];
  /** Agents who reacted (the `react` tool). */
  agentIds: string[];
}

/** Rows (oldest first) → one entry per reaction, in the order each was first given. */
export function groupReactions(rows: { reaction: string; userId: string | null; agentId: string | null }[]) {
  const out: ReactionCount[] = [];
  for (const row of rows) {
    let found = out.find((x) => x.reaction === row.reaction);
    if (!found) {
      found = { reaction: row.reaction, count: 0, userIds: [], agentIds: [] };
      out.push(found);
    }
    found.count += 1;
    if (row.userId) found.userIds.push(row.userId);
    else if (row.agentId) found.agentIds.push(row.agentId);
  }
  return out;
}

/** `meta.replyTo` of a quote reply: the message it answers, as it was when quoted. */
export interface ReplyRef {
  messageId: string;
  /** The quoted message's thread (null = main timeline). */
  threadId: string | null;
  author: { type: "person" | "agent" | "app"; id: string | null };
  authorName: string;
  excerpt: string;
  /** The quoted message's GIF, sticker (ADR 0091) or voice (ADR 0100): a quote of one with no text still says what it was. */
  mediaKind?: MessageMedia["kind"] | "voice";
  /** The original is gone (`withGoneQuotes`, when listed): its words and author go with it. */
  deleted?: true;
}

export const REPLY_EXCERPT_LENGTH = 200;

/** One line of a message for a quote: its plain words, ~200 chars. */
export function replyExcerpt(body: string, max = REPLY_EXCERPT_LENGTH): string {
  // Doug: cut on a whole character, as the apps' `quoteExcerpt` does.
  return clipWhole(plainLine(body, max), max);
}

/** Files a person may attach to one message. */
export const MAX_MESSAGE_ATTACHMENTS = 10;

/** What the app sends for a GIF or a sticker (ADR 0091): only what picks it; the rest is looked up. */
export type MessageMediaInput = { kind: "gif"; id: string } | { kind: "sticker"; agentId: string; mood: StickerMood };

/**
 * Why a GIF or sticker can't be sent: `message.media_off` (GIFs or stickers off here, or no GIF provider now) and
 * `message.media_not_found` (no such GIF at the workspace's rating, or no such agent here). The route answers 422.
 */
export const MEDIA_REFUSALS: readonly string[] = ["message.media_off", "message.media_not_found"];

/** Model and tokens of the run that wrote an agent message (no money: everyone in the channel sees it). */
export interface MessageUsage {
  model: string;
  inputTokens: number;
  outputTokens: number;
}

/** A message as the people who read its conversation see it, with `meta.liveRef` read out (ADR 0199). */
export const messageView = (m: Message): MessageView => {
  const liveRef = liveRefOf(m.meta);
  return {
    id: m.id,
    channelId: m.channelId,
    threadId: m.threadId,
    author: { type: m.authorType, id: authorIdOf(m) },
    // A line an agent wrote in the answer lines' shape that draws nothing never reaches an app, whatever its version
    // (docs/adr/doug-0054-rich-answers.md). A person's words are as typed.
    body: m.authorType === "agent" ? withoutStrayDirectives(m.body) : m.body,
    mentionedAgentIds: m.mentionedAgentIds,
    mentionedUserIds: m.mentionedUserIds,
    agentRunId: m.agentRunId,
    meta: m.meta,
    clientId: typeof m.meta.clientId === "string" ? m.meta.clientId : null,
    ...(liveRef ? { liveRef } : {}),
    createdAt: m.createdAt.toISOString(),
  };
};

export interface Receipts {
  seenBy: string[];
  pickedBy: string[];
  handled: {
    agentId: string;
    /** The run answering it: its own, the task it was steered into, or the run its answer resumed. */
    runId: string;
    status: "queued" | "running" | "waiting_approval" | "waiting_input" | "done" | "failed" | "canceled";
    /** `no_ai`: it failed for want of an AI to think with. */
    reason?: typeof NO_AI;
    /** `failed` for another reason: why, for the app to word (`runErrorDetail`). */
    errorCode?: string;
    errorParams?: Record<string, string>;
    /** `waiting_input` parked on a provider outage: it retries by itself. */
    outage?: true;
    /** That outage is a spent quota (docs/adr/doug-0122), with when it renews if known. */
    quota?: { until?: string };
    /** `waiting_input` for its computer: in line for room (`queued`) or for it to come back (`away`). */
    computer?: "queued" | "away" | "line";
    /** `waiting_input` on its plan's limit or its budget: it answers when that renews. */
    usage?: "plan" | "budget";
    /** It ended without answering: passed and posted nothing, or canceled before it started. */
    passed?: true;
  }[];
  /** Agents it mentions that won't answer (they don't reply to this person, or a mission's agent). */
  blocked: string[];
  /** Agents it only mentions as part of the request to another agent: no run, by design (not blocked). */
  referenced?: string[];
  /** Routed to nobody: the organization had no AI connected. */
  noAi?: true;
  /** Routed to nobody: the workspace used up its platform AI for the month, so only @mentions start agents. */
  platformCap?: true;
  /** The router's step that picked (ADR 0074); absent for a decision made before the chain. */
  decidedBy?: DecidedBy;
  /** No step could read it and no rule fit: only a mention reaches an agent. */
  reason?: typeof MENTION_NEEDED;
}

/** `meta.referencedAgentIds`: agents a person's message only references (no run; see `classifyAddressees`). */
export const referencedOf = (meta: Record<string, unknown>) =>
  Array.isArray(meta.referencedAgentIds)
    ? meta.referencedAgentIds.filter((v): v is string => typeof v === "string")
    : [];

// A stale metadata entry must not make an entire page fail its uuid[] query.
const receiptId = (id: unknown) => (typeof id === "string" && UUID.test(id) ? id.toLowerCase() : null);
const steeredOf = (m: Message) =>
  Array.isArray(m.meta.steeredRunIds) ? m.meta.steeredRunIds.flatMap((id) => receiptId(id) ?? []) : [];
const questionOf = (m: Message) => receiptId(m.meta.answersQuestionId);

/**
 * Receipts for messages, from what is already stored: the routing decision
 * (candidates = seen), mentions, the runs each message triggered, the task in
 * progress it was steered into (`meta.steeredRunIds`) and the run its answer
 * resumed (`meta.answersQuestionId`). Router off or no candidates → empty receipts.
 */
export async function receiptsFor(db: Database, orgId: string, list: Message[]): Promise<Map<string, Receipts>> {
  const ids = list.map((m) => m.id);
  if (ids.length === 0) return new Map();
  const steeredIds = [...new Set(list.flatMap(steeredOf))];
  const questionIds = [...new Set(list.map(questionOf).filter((v): v is string => v !== null))];
  const runFields = {
    id: schema.agentRuns.id,
    triggerMessageId: schema.agentRuns.triggerMessageId,
    agentId: schema.agentRuns.agentId,
    status: schema.agentRuns.status,
    error: schema.agentRuns.error,
    outage: outageParkedSql,
    quota: outageQuotaSql,
    computer: computerWaitSql,
    usage: usageWaitSql,
    passed: passedSql,
  };
  const [decisions, runs, steeredRuns, answeredRuns] = await Promise.all([
    db
      .select({
        messageId: schema.routingDecisions.messageId,
        candidates: schema.routingDecisions.candidates,
        error: schema.routingDecisions.error,
        strategy: schema.routingDecisions.strategy,
        selected: schema.routingDecisions.selectedAgentIds,
      })
      .from(schema.routingDecisions)
      .where(and(eq(schema.routingDecisions.orgId, orgId), inArray(schema.routingDecisions.messageId, ids))),
    db
      .select(runFields)
      .from(schema.agentRuns)
      .where(and(eq(schema.agentRuns.orgId, orgId), inArray(schema.agentRuns.triggerMessageId, ids))),
    steeredIds.length
      ? db
          .select(runFields)
          .from(schema.agentRuns)
          .where(and(eq(schema.agentRuns.orgId, orgId), inArray(schema.agentRuns.id, steeredIds)))
      : Promise.resolve([]),
    questionIds.length
      ? db
          .select({ questionId: agentQuestions.id, ...runFields })
          .from(agentQuestions)
          .innerJoin(schema.agentRuns, eq(schema.agentRuns.id, agentQuestions.runId))
          .where(
            and(
              eq(agentQuestions.orgId, orgId),
              eq(schema.agentRuns.orgId, orgId),
              inArray(agentQuestions.id, questionIds),
            ),
          )
      : Promise.resolve([]),
  ]);
  return messageReceipts(list, { decisions, runs, steeredRuns, answeredRuns });
}

function messageReceipts(list: Message[], { decisions, runs, steeredRuns, answeredRuns }: ReceiptRows) {
  const out = new Map<string, Receipts>();
  const byMessage = new Map(decisions.map((d) => [d.messageId, d]));
  const steeredById = new Map(steeredRuns.map((r) => [r.id, r]));
  const answeredByQuestion = new Map(answeredRuns.map((r) => [r.questionId, r]));
  const runsByTrigger = new Map<string, typeof runs>();
  for (const r of runs) {
    const bucket = runsByTrigger.get(r.triggerMessageId);
    if (bucket) bucket.push(r);
    else runsByTrigger.set(r.triggerMessageId, [r]);
  }
  for (const m of list) {
    const answered = answeredByQuestion.get(questionOf(m) ?? "");
    const all = [
      ...(runsByTrigger.get(m.id) ?? []),
      ...steeredOf(m).flatMap((id) => steeredById.get(id) ?? []),
      ...(answered ? [answered] : []),
    ];
    // First match per agent wins, in trigger, steering and answer order.
    const picked = new Set<string>();
    const mine = all.filter(({ agentId }) => {
      if (picked.has(agentId)) return false;
      picked.add(agentId);
      return true;
    });
    const decision = byMessage.get(m.id);
    const seenBy = [
      ...new Set([...(decision?.candidates ?? []).map((c) => c.agentId), ...m.mentionedAgentIds, ...picked]),
    ];
    const selected =
      m.authorType === "agent" && decision?.strategy.startsWith("mention-") ? (decision.selected ?? []) : undefined;
    const referenced = (
      selected ? m.mentionedAgentIds.filter((id) => !selected.includes(id)) : referencedOf(m.meta)
    ).filter((id) => !picked.has(id));
    out.set(m.id, {
      seenBy,
      pickedBy: [...picked],
      handled: mine.map((r) => ({
        agentId: r.agentId,
        runId: r.id,
        // Asking its computer from the line it still waits, as `computer` says.
        status: r.computer === "queued" ? ("waiting_input" as const) : r.status,
        ...(r.error === NO_AI ? { reason: NO_AI } : {}),
        ...(r.status === "failed" && r.error !== NO_AI ? runErrorDetail(r.error) : {}),
        ...(r.outage ? { outage: true as const } : {}),
        ...(r.quota ? { quota: r.quota } : {}),
        ...(r.computer ? { computer: r.computer } : {}),
        ...(r.usage ? { usage: r.usage } : {}),
        ...(r.passed ? { passed: true as const } : {}),
      })),
      // A person's mention always starts, steers or resumes a run, unless that agent can't answer them
      // or the message only references it.
      blocked:
        m.authorType === "person"
          ? m.mentionedAgentIds.filter((id) => !picked.has(id) && !referenced.includes(id))
          : [],
      ...(referenced.length > 0 ? { referenced } : {}),
      ...(decision?.error === NO_AI ? { noAi: true as const } : {}),
      ...(decision?.strategy === KEPT_ON_HOLD ? { kept: true as const } : {}),
      ...(decision?.error === PLATFORM_CAP ? { platformCap: true as const } : {}),
      ...decisionOf(decision?.strategy, m.authorUserId),
    });
  }
  return out;
}

/** What a routing decision's `strategy` tells a receipt: who picked, or that nobody could. */
function decisionOf(strategy: string | undefined, authorUserId: string | null): Pick<Receipts, "decidedBy" | "reason"> {
  if (strategy === undefined) return {};
  if (strategy === "none") return { reason: MENTION_NEEDED };
  const decidedBy = decidedByOf(strategy, authorUserId);
  return decidedBy ? { decidedBy } : {};
}

/**
 * `@handle` tokens in a message, lower-cased and de-duplicated. Emails (`a@b.c`) are not mentions, nor is a name inside
 * a quote: whoever quotes a passage isn't calling who it names (docs/adr/doug-0232-quote-a-passage.md).
 */
export function parseMentionHandles(body: string): string[] {
  const found = new Set<string>();
  for (const match of withoutQuotes(body).matchAll(/(^|[^\w@.])@([a-zA-Z0-9][a-zA-Z0-9_-]{1,31})(?![\w@-])/g)) {
    if (match[2]) found.add(match[2].toLowerCase());
  }
  return [...found];
}

/** Code and links, as the apps show them (a fence nobody closed runs to the end): what stands there stays as written. */
const CODE_OR_LINK = /```[\s\S]*?(?:```|$)|`[^`\n]+`|\[[^\]]*\]\([^)\s]*\)|https?:\/\/\S+/;

/**
 * An agent's text with each `@Full Name` of a person among `members` as their `@handle`, its real mention: agents write
 * the names they read, and a mention is one word. Only the whole name, the longest one first, ignoring case. A name two
 * members share, or the full name of someone outside the conversation (`outsiders`), mentions nobody: it loses its @, or
 * `@Ana` of `@Ana Souza` would reach whoever holds that handle. A name that is also a member's handle already mentions
 * them, and code, links and package scopes (`@ana/kit`) stay as written.
 */
export function mentionsByName(
  body: string,
  members: { name: string | null; handle: string | null; person: boolean }[],
  outsiders: (string | null)[] = [],
): string {
  const key = (name: string) => name.trim().normalize("NFC").toLowerCase();
  const named = new Map<string, typeof members>();
  for (const m of members) {
    const name = key(m.name ?? "");
    if (name) named.set(name, [...(named.get(name) ?? []), m]);
  }
  // One word is a handle's business, whoever holds it.
  const elsewhere = outsiders.map((n) => key(n ?? "")).filter((n) => n.includes(" "));
  if (named.size === 0 && elsewhere.length === 0) return body;
  const handles = new Set(members.map((m) => m.handle));
  const names = [...new Set([...named.keys(), ...elsewhere].flatMap((n) => [n, n.normalize("NFD")]))]
    .sort((a, b) => b.length - a.length)
    .map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join("|");
  const mention = new RegExp(
    `${CODE_OR_LINK.source}|(^|[^\\p{L}\\p{N}_@./])@(${names})(?![\\p{L}\\p{N}_@/-]|\\.[\\p{L}\\p{N}])`,
    "giu",
  );
  return body.replace(mention, (whole, before: string | undefined, written: string | undefined) => {
    if (written === undefined) return whole;
    const name = key(written);
    if (handles.has(name)) return whole;
    const [one, other] = named.get(name) ?? [];
    if (!one || other) return `${before}${written}`;
    return one.person && one.handle ? `${before}@${one.handle}` : whole;
  });
}

/** `mentionsByName` for a message going to `channelId`: its people and agents, an agent's message only. */
async function withNamedMentions(tx: Executor, input: NewMessage, body: string) {
  if (input.author.type !== "agent" || !/@\p{L}/u.test(body)) return body;
  const { organizationMembers, users } = schema;
  // ponytail: reads every member's name for such a message; filter by the text in SQL if a workspace's size calls for it.
  const people = await tx
    .select({ name: users.name, handle: organizationMembers.handle, here: channelMembers.userId })
    .from(organizationMembers)
    .innerJoin(users, eq(users.id, organizationMembers.userId))
    .leftJoin(
      channelMembers,
      and(eq(channelMembers.channelId, input.channelId), eq(channelMembers.userId, organizationMembers.userId)),
    )
    .where(eq(organizationMembers.orgId, input.orgId));
  const teammates = await tx
    .select({ name: agents.name, handle: agents.handle })
    .from(channelMembers)
    .innerJoin(agents, eq(agents.id, channelMembers.agentId))
    .where(and(eq(channelMembers.channelId, input.channelId), isNull(agents.archivedAt)));
  return mentionsByName(
    body,
    [
      ...people.filter((p) => p.here).map((p) => ({ ...p, person: true })),
      ...teammates.map((a) => ({ ...a, person: false })),
    ],
    people.filter((p) => !p.here).map((p) => p.name),
  );
}

/**
 * `#name` channel references in a message, lower-cased and de-duplicated, outside code and links (they stay as
 * typed), by the rule the apps share (`CHANNEL_REF`).
 */
export function parseChannelNames(body: string): string[] {
  const prose = body
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`[^`\n]+`/g, " ")
    .replace(/\[[^\]]*\]\([^)\s]*\)|https?:\/\/\S+/g, " ");
  const found = new Set<string>();
  for (const match of prose.matchAll(CHANNEL_REF)) {
    if (match[2]) found.add(match[2].toLowerCase());
  }
  return [...found];
}

/**
 * `{ channelRefs }` for a new message's meta: each `#name` it writes → the channel's id (`{}` when none), so the link
 * survives a rename. Archived channels count (they show as archived). A private channel only when the message is
 * posted in it: `meta` reaches every reader, and only then are they all its members. Elsewhere its members' apps
 * match the channel by its current name.
 */
function channelRefsSql(orgId: string, channelId: string, names: string[]) {
  // Names match [a-z0-9_-]: safe as an array literal.
  return sql`coalesce((select jsonb_build_object('channelRefs', jsonb_object_agg(c.name, c.id)) from ${channels} c
      where c.org_id = ${orgId}::uuid and c.kind = 'channel' and c.name = any(${`{${names.join(",")}}`}::text[])
        and (c.visibility = 'public' or c.id = ${channelId}::uuid)
      having count(*) > 0), '{}'::jsonb)`;
}

/**
 * The org's agents an agent's text @mentions that aren't members of `channelId`: a mention reaches only members
 * (`insertMessageWithRuns`), so for them it is plain text that wakes nobody. Handles, lower case; never the author,
 * an archived agent or a handle a person holds (the @ is theirs). In a task's conversation (ADR 0145) the ones that see
 * the task join it first, as `insertMessageWithRuns` does, so they are reached; in a live file's (ADR 0199), the ones
 * that may work on the file.
 */
export async function unreachedAgents(
  db: Executor,
  input: { orgId: string; channelId: string; authorAgentId: string; body: string; handedTo?: string },
): Promise<string[]> {
  const handles = parseMentionHandles(input.body);
  if (handles.length === 0) return [];
  const current = await currentHandles(db, input.orgId, handles);
  await admitTaskAgents(db, input.orgId, input.channelId, { handles: current });
  await admitFileAgents(db, input.orgId, input.channelId, { handles: current });
  const rows = await db
    .select({ handle: agents.handle })
    .from(agents)
    .where(
      and(
        eq(agents.orgId, input.orgId),
        isNull(agents.archivedAt),
        inArray(agents.handle, handles),
        ne(agents.id, input.authorAgentId),
        sql`not exists (select 1 from ${channelMembers} cm
          where cm.channel_id = ${input.channelId}::uuid and cm.agent_id = ${agents.id})`,
        sql`not exists (select 1 from ${schema.organizationMembers} om
          where om.org_id = ${input.orgId}::uuid and om.handle = ${agents.handle})`,
        input.handedTo
          ? sql`not exists (select 1 from ${schema.agentConsultations} c
              where c.asker_run_id = ${input.handedTo}::uuid and c.target_agent_id = ${agents.id})`
          : undefined,
      ),
    );
  return rows.map((r) => r.handle).sort();
}

/**
 * The people an agent's text @mentions who hear nothing of it: members it names by handle, or by a full name
 * (`withNamedMentions` drops that @ of someone outside), who don't read `channelId` (a mention notifies only them,
 * `insertMessageWithRuns`: its members, an administrator in a channel, a task's or a live file's reader in its
 * conversation). Their handles, lower case; never a blocked account or one waiting for its deletion.
 */
export async function unreachedPeople(
  db: Executor,
  input: { orgId: string; channelId: string; body: string },
): Promise<string[]> {
  if (!input.body.includes("@")) return [];
  const handles = parseMentionHandles(input.body);
  const rows = rowsOf<{ handle: string }>(
    await db.execute(sql`select om.handle from ${schema.organizationMembers} om
      join ${schema.users} on ${schema.users.id} = om.user_id
      join ${channels} c on c.id = ${input.channelId}::uuid
      where om.org_id = ${input.orgId}::uuid and om.handle is not null and ${accountInUse}
        and (om.handle = any(${`{${handles.join(",")}}`}::text[])
          or (strpos(${schema.users.name}, ' ') > 0 and strpos(lower(${input.body}::text), lower('@' || ${schema.users.name})) > 0))
        and not exists (select 1 from ${channelMembers} cm where cm.channel_id = c.id and cm.user_id = om.user_id)
        and not (c.kind = 'channel' and ${maySql(sql`om.org_id`, sql`om.user_id`, "administrator")})
        and not (c.kind = 'task' and ${taskReaderSql(sql`c.id`, sql`om.user_id`)})
        and not (c.kind = 'file' and ${fileConversationReaderSql(sql`c.id`, sql`om.user_id`)})`),
  );
  return rows.map((r) => r.handle).sort();
}

/**
 * What the agent reads about its mentions that reached nobody (`unreachedAgents`, `unreachedPeople`): who, and how to
 * reach them if it meant to. `canAdd`: a channel, where `add_agent_to_channel` brings an agent in with the rights of
 * the person behind the run; a DM keeps its participants. `routine`: a routine's run, whose DMs go to its creator only.
 * In the past tense: the line stays under the message, also after they join.
 */
export function unreachedNote(
  handles: string[],
  where: string,
  canAdd: boolean,
  people: string[] = [],
  routine = false,
): string {
  const named = (list: string[]) => list.map((h) => `@${h}`).join(", ");
  const one = handles.length === 1;
  const it = one ? "it" : "them";
  const agents = handles.length
    ? `${named(handles)} ${one ? "wasn't" : "weren't"} in ${where}, so your mention didn't reach ${it}. If you meant ${it} to act or answer, use tell_agent or ask_agent${canAdd ? `, or add ${it} to ${where} with add_agent_to_channel (it works with the rights of the person you work for)` : ""}.`
    : "";
  const persons = people.length
    ? `${named(people)} ${people.length === 1 ? "wasn't" : "weren't"} in ${where}, so your mention didn't notify them. If they should see it, ${routine ? "post it where they read with post_message" : "tell them with send_dm"}.`
    : "";
  return [agents, persons].filter(Boolean).join(" ");
}

/** An agent's message may bring in one more agent only up to this hop (ADR 0034); `router.ts` enforces it too. */
export const AGENT_CHIME_IN_MAX_HOP = 2;
/** A reply waits this long before its thread is assessed (`threads.assess`); a newer reply's job takes over. */
export const THREAD_ASSESS_DELAY_MS = 2 * 60_000;
/**
 * The floor: a person's follow-up without @ in a channel's main timeline goes to the agent's run
 * still answering that person there, when it was asked within this window (else the router decides).
 */
export const FLOOR_WINDOW_MS = 30 * 60_000;

/**
 * An agent's message written by a run takes that run's hop and stretch (ADR 0089) from its row in its own insert
 * (`hop` only when the row is gone): a person may have rerooted the run since its caller read it. One no run wrote
 * (a notice, a task's end, a follow-up line) says its stretch: the run's it belongs to, or null for a root (a
 * routine's report, a line that wakes nobody).
 */
export type MessageAuthor =
  | { type: "person"; userId: string }
  /** An integration app posting as itself (ADR 0251): `meta.app` names it, the caller writes it. */
  | { type: "app"; appId: string }
  | { type: "agent"; agentId: string; runId: string; hop: number }
  | { type: "agent"; agentId: string; runId: null; hop: number; stretchId: string | null };

export interface NewMessage {
  orgId: string;
  channelId: string;
  threadId?: string | null;
  author: MessageAuthor;
  body: string;
  meta?: Record<string, unknown>;
  /**
   * How it reached the server (`MessageOrigin`, ADR 0250). A person's message defaults to `app` (typed in DougBot's own
   * apps): whatever posts one from anywhere else (a token, an AI app, WhatsApp, the Approval Portal, a bridge, the
   * server itself) says so here.
   */
  origin?: schema.MessageOrigin;
  /** Placed at this time instead of now (an agent's text that came before a card already posted). */
  createdAt?: Date;
  /**
   * A person's app id for this send (trimmed, at most 64 chars): a resend with the same one by the same
   * person returns the message already written (`duplicate`), with nothing else written. Ignored for agents.
   */
  clientId?: string | null;
}

/** A `clientId` as it is stored and claimed: trimmed, at most 64 chars; empty is none. */
const normalizeClientId = (id: string | null | undefined) => id?.trim().slice(0, 64) || null;

/** How long a person's `clientId` keeps a resend from writing the message again. */
export const MESSAGE_CLIENT_ID_TTL_MS = 7 * 24 * 3600_000;

/** Forgets `clientId`s older than the TTL (a resend that late writes a new message). Returns rows deleted. */
export async function pruneMessageClientIds(db: Executor, olderThanMs = MESSAGE_CLIENT_ID_TTL_MS): Promise<number> {
  const deleted = await db
    .delete(schema.messageClientIds)
    .where(lt(schema.messageClientIds.createdAt, new Date(Date.now() - olderThanMs)))
    .returning({ id: schema.messageClientIds.messageId });
  return deleted.length;
}

/**
 * Writes a message and its `message.posted` outbox event (mentions or router)
 * in the caller's transaction. Mentions resolve to active agents that are members of the
 * channel; an agent never mentions itself. No permission checks: callers
 * (`postPersonMessage`, the run executor) do them.
 */
export async function insertMessage(tx: Executor, input: NewMessage): Promise<Message> {
  return (await insertMessageWithRuns(tx, input, { startRuns: false })).message;
}

interface RawMessage {
  id: string;
  created_at: Date | string;
  org_id: string;
  channel_id: string;
  thread_id: string | null;
  author_type: Message["authorType"];
  author_user_id: string | null;
  author_agent_id: string | null;
  body: string;
  mentioned_agent_ids: string[] | string | null;
  mentioned_user_ids: string[] | string | null;
  hop: number;
  stretch_id: string | null;
  agent_run_id: string | null;
  meta: Record<string, unknown> | string | null;
  origin: schema.MessageOrigin;
  edited_at: Date | string | null;
  deleted_at: Date | string | null;
  runs: { id: string; agentId: string; replyInThread: boolean }[] | string | null;
  /** Agents the sender addressed but can't talk to. */
  blocked?: string[] | string | null;
  /** Active runs this message was delivered to (no new run). */
  steered?: { id: string; agentId: string }[] | string | null;
  /** The open question this reply answered: the run it resumes and its agent. */
  answered?: { id: string | null; agentId: string } | string | null;
  /** The reply reopened a closed thread. */
  reopened?: boolean | null;
}

async function isThreadArchived(db: Executor, orgId: string, rootId: string) {
  const [row] = await db
    .select({ state: threads.state })
    .from(threads)
    .where(and(eq(threads.orgId, orgId), eq(threads.rootMessageId, rootId)));
  return row?.state === "archived";
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const asDate = (v: Date | string | null) => (v === null ? null : v instanceof Date ? v : new Date(v));
const parseUuidArray = (v: string[] | string | null) =>
  Array.isArray(v) ? v : v ? v.replace(/^{|}$/g, "").split(",").filter(Boolean) : [];
const parseJson = <T>(v: T | string | null, fallback: T): T =>
  typeof v === "string" ? (JSON.parse(v) as T) : (v ?? fallback);

/**
 * Writes a message in ONE statement (the database may be far away): thread
 * check, mention resolution (active agents that are members of the
 * channel; an agent never mentions itself), the message, its outbox rows
 * (`search.index`, `message.posted`), and, with `startRuns` for a person's
 * message, the runs of the agents that will surely answer (mentioned ones,
 * or the agent of a DM) with their `agent_run.execute` jobs. Atomic like a
 * transaction. No permission checks: callers do them.
 */
export async function insertMessageWithRuns(
  tx: Executor,
  input: NewMessage,
  /**
   * `deliver: false`: a person's message written on their behalf (a routine's trigger) answers no open
   * question and joins no run in progress; only the runs its caller starts read it.
   * `kind`: the conversation's kind, when the caller has read it (it never changes): see `kindIs`.
   * `quotedRunId`: the quoted message's `agentRunId` when already resolved by `replyRefFor`, avoiding a redundant
   * scan of partitioned `messages` inside `quotesRun`.
   */
  options: {
    startRuns: boolean;
    deliver?: boolean;
    localReport?: boolean;
    kind?: (typeof schema.channels.$inferSelect)["kind"];
    quotedRunId?: string | null;
  },
): Promise<{
  message: Message;
  /** `replyInThread`: it answers under the message (ADR 0214). */
  runs: { id: string; agentId: string; replyInThread: boolean }[];
  blocked: string[];
  /** Runs already active in this conversation that will read the message at their next step. */
  steered: { id: string; agentId: string }[];
  /** The open question a person's reply answered: the run it resumes (null if gone) and its agent. */
  answered: { id: string | null; agentId: string } | null;
  /** A person's reply reopened a closed thread. */
  reopened: boolean;
  /** A resend (same person and `clientId`): `message` is the one already written; nothing was written now. */
  duplicate: boolean;
}> {
  const written = input.body.trim();
  const body = await withNamedMentions(
    tx,
    input,
    input.author.type === "agent" ? await withOwnFileLinks(tx, input.orgId, written) : written,
  );
  // Files alone are a message (`meta.artifacts`), and so is a GIF or a sticker (`meta.media`, ADR 0091): the
  // text may be empty then.
  const attached = input.meta?.artifacts;
  if (input.author.type === "agent" && input.author.runId && Array.isArray(attached))
    await verifyDelivery(tx, input.orgId, attached);
  const generations = input.author.type === "agent" && input.meta?.generations;
  const files =
    (Array.isArray(attached) && attached.length > 0) || (Array.isArray(generations) && generations.length > 0);
  const media = mediaOf(input.meta);
  if (body === "" && !files && !media) throw new ValidationError("Message is empty");
  // A GIF or a sticker alone is like a reaction (ADR 0091 §1): it routes to nobody, starts no run, reaches no run in
  // progress (nor answers its question), suggests nothing in a mission and reopens no thread. Agents read it in the
  // conversation later. Nothing to search in it either.
  const mediaOnly = body === "" && !files && media !== null;
  // The sticker or GIF an agent adds after its own reply is silent (ADR 0091 §4): it notifies nobody, and a thread
  // waits for the reply's own assessment. So is an agent's first line before its answer (docs/adr/doug-0037), and its
  // "Aprendi a fazer isso" under one (ADR 0120, addendum 2026-11-20).
  const silent =
    isMediaAfterReply(input.meta) ||
    isQuickAck(input.meta) ||
    isLearnedLine(input.meta) ||
    isMemoryReviewLine(input.meta) ||
    isAutoMovedWork(input.meta);
  if (body.length > MAX_MESSAGE_LENGTH)
    throw new ValidationError(`Message is longer than ${MAX_MESSAGE_LENGTH} characters`, "message.too_long", {
      length: body.length,
      max: MAX_MESSAGE_LENGTH,
    });
  const mentions = await currentHandles(tx, input.orgId, parseMentionHandles(body));
  const person = input.author.type === "person";
  // An integration app's message (ADR 0251) addresses agents as a person's does (mentions, routing, runs), but it is
  // nobody's: it answers no question, mentions no one for everyone, and joins only the runs answering that same app.
  const appId = input.author.type === "app" ? input.author.appId : null;
  const speaker = person || appId !== null;
  // A task's conversation (ADR 0145): an agent another agent mentions there joins it when it sees the task, as with a
  // person's mention (`postPersonMessage`), so the mention wakes it (hop limits as anywhere); a live file's (ADR 0199)
  // when it may work on the file. Elsewhere it adds no one.
  if (input.author.type === "agent" && mentions.length > 0) {
    await admitTaskAgents(tx, input.orgId, input.channelId, { handles: mentions });
    await admitFileAgents(tx, input.orgId, input.channelId, { handles: mentions });
  }
  // Handles match [a-z0-9_-]: safe as an array literal.
  const handles = `{${mentions.join(",")}}`;
  const id = Bun.randomUUIDv7();
  const userId = input.author.type === "person" ? input.author.userId : null;
  const agentId = input.author.type === "agent" ? input.author.agentId : null;
  const runId = input.author.type === "agent" ? input.author.runId : null;
  const hop = input.author.type === "agent" ? input.author.hop : 0;
  const stretchId =
    (input.author.type === "agent" && input.author.runId === null ? input.author.stretchId : null) ?? null;
  const threadId = input.threadId ?? null;
  const origin: schema.MessageOrigin = person ? (input.origin ?? "app") : appId ? "integration" : "agent";
  const channelNames = parseChannelNames(body);
  // `@todos` (any language's word, `mentionsEveryone`) from a person who may `mention_everyone`: every member of the
  // conversation is mentioned, but in a DM (plain text there). Never an agent's: one mentioning everyone would wake
  // every agent here, and they would answer each other.
  const everyone = person && mentionsEveryone(withoutQuotes(body));
  // Server-rendered private reports must not start downstream inference, including embeddings.
  const localReport = options.localReport === true;
  if (localReport && (speaker || threadId || options.startRuns)) throw new Error("Expected an agent report");
  const startRuns = options.startRuns && speaker && !mediaOnly;
  const deliver = speaker && options.deliver !== false && !mediaOnly;
  // A quote reply's quoted message (`replyRefFor` wrote it, never the client).
  const quotedId = person ? (input.meta?.replyTo as ReplyRef | undefined)?.messageId : undefined;
  const quotedMessageId = quotedId && UUID.test(quotedId) ? quotedId : null;
  // Only a person's reply answers an agent's question. Typed in DougBot's own apps, where the question is a card, only a
  // quote of that card answers it (docs/adr/doug-0152-task-scoped-cards.md): any other message is a new request and the
  // card waits for its own answer. Where no card shows (WhatsApp, a bridged chat, an AI app), the person's next words
  // there still answer it.
  const cardless = origin !== "app";
  const answers = deliver && person && (quotedMessageId !== null || cardless);
  const steerNow = input.meta?.steerNow === true;
  // Held for the turn after the running one whatever the agent's busy mode: an AI app's `steer_task` with
  // `mode: "queue"` (docs/adr/doug-0158-external-ai-mcp-workflow.md). Written by the server, never by a client.
  const queueAfter = input.meta?.queueAfter === true;
  // Agents the person only referenced (`classifyAddressees`): mentioned, but no run and no steering.
  const referenced = `{${(person ? referencedOf(input.meta ?? {}) : []).filter((v) => UUID.test(v)).join(",")}}`;
  // A quote reply to an agent's message is for that agent (`replyRefFor` wrote it, never the client).
  const quoted = person ? (input.meta?.replyTo as ReplyRef | undefined)?.author : undefined;
  const quotedAgentId = quoted?.type === "agent" && quoted.id && UUID.test(quoted.id) ? quoted.id : null;
  /**
   * SQL: the message is for another agent than `agent`: it doesn't mention it, and mentions others or quotes another
   * agent's message (a mention wins: "@dev see what Theo said" quoting Theo is for Dev). Then no task in progress of
   * `agent`, question of its, background work or held run takes it: it is routed.
   */
  const forAnother = (agent: SQL) => sql`(${agent} not in (select id from mentioned)
    and (exists (select 1 from mentioned)${
      quotedAgentId
        ? sql`
      or ${agent} <> ${quotedAgentId}::uuid`
        : sql``
    }))`;
  /**
   * SQL: a reply in a thread joins run `r` (a row of `cand_runs`) only when the person talks to its agent there: not
   * for another agent, and it quotes that agent, the run answers this person, or that agent spoke last in the thread.
   * Reads precomputed `r.trigger_by_user`, `thread_last_agent`, and `thread_root` to avoid per-clause scans of
   * partitioned `messages`.
   */
  const talkingTo = (r: SQL) => sql`(not ${forAnother(sql`${r}.agent_id`)} and (
    ${r}.agent_id = ${quotedAgentId}::uuid
    or ${r}.trigger_by_user
    or ${r}.agent_id = coalesce(
      (select author_agent_id from thread_last_agent limit 1),
      (select author_agent_id from thread_root limit 1))))`;
  /**
   * SQL: the author may join run `r` (a row of `cand_runs`). One asked by someone else read the agent's private
   * workings, so who those were kept from gets a run of their own (docs/adr/doug-0201-agents-answer-the-whole-team.md §3).
   */
  const sharesWorkings = (r: SQL) => sql`(${r}.workings_open or ${r}.trigger_by_user)`;
  /**
   * SQL: run `r` waits on a card a person answers on the card itself (docs/adr/doug-0152-task-scoped-cards.md): an
   * approval, a secret, a question, help in its browser or on its computer, a device, an app to connect, a mission's
   * decision; not another agent's answer, and not its computer or plan (`waitingForBrain`). A person's message reaches
   * such a run only when it quotes it (`quotesRun`); any other starts a run of its own (`held`). `holdsMessages` says
   * the same after the insert.
   */
  const parkedOnCard = (r: SQL) => sql`(${r}.status = 'waiting_input' and ${r}.waiting_machine_id is null
    and coalesce(jsonb_typeof(${r}.transcript -> 'waitingForBrain'), 'null') = 'null'
    and exists (select 1 from jsonb_array_elements(case when jsonb_typeof(${r}.transcript #> '{pending,calls}') = 'array'
        then ${r}.transcript #> '{pending,calls}' else '[]'::jsonb end) pc
      where coalesce(jsonb_typeof(pc -> 'result'), 'null') = 'null'
        and (pc ->> 'approvalId' is not null or pc ->> 'secretRequestId' is not null or pc ->> 'questionId' is not null
          or (pc ->> 'waitId' is not null and not exists (select 1 from ${schema.agentConsultations} pac
            where pac.org_id = ${r}.org_id and pac.asker_run_id = ${r}.id and pac.wait_id = pc ->> 'waitId')))))`;
  /** SQL: the message quotes run `r`: a message it wrote (its card, its reply) or the one that asked it. */
  const quotesRun = (r: SQL) => {
    if (!quotedMessageId) return sql`false`;
    if (options.quotedRunId !== undefined) {
      return options.quotedRunId
        ? sql`(${r}.id = ${options.quotedRunId}::uuid or ${r}.trigger_message_id = ${quotedMessageId}::uuid)`
        : sql`(${r}.trigger_message_id = ${quotedMessageId}::uuid)`;
    }
    return sql`exists (select 1 from quoted_msg qm where qm.agent_run_id = ${r}.id or qm.id = ${r}.trigger_message_id)`;
  };
  /** SQL: a person's message that leaves run `r` alone: it waits on a card and the message doesn't quote it. */
  const cardHolds = (r: SQL) => sql`(${person}::boolean and ${parkedOnCard(r)} and not ${quotesRun(r)})`;
  // Where it reaches runs from (`joinsRun`) when it is new in the main timeline. It calls several agents: where it
  // answers in the thread under it, it joins none of their runs (ADR 0214 §5). Uses precomputed `cand_runs` flags
  // so `messages` is scanned once across `floor_runs` and `active` instead of per predicate.
  const tabLink = typeof input.meta?.tabLink === "string" ? input.meta.tabLink : null;
  const panelSession = !threadId && isPanelSession(input.meta);
  const joinsMain = (r: SQL): SQL => {
    if (panelSession) return sql`false`;
    const asked = sql`(${inChannelRun(r)} or (${r}.reply_in_thread and ${r}.root_asked_by_user and not ${r}.root_is_panel))`;
    const joins = tabLink ? sql`(${asked} and not ${r}.trigger_other_tab)` : asked;
    return sql`(${joins} and not (((select count(*) from answering) > 1) and exists (select 1 from channels jc
      where jc.id = ${r}.channel_id and jc.kind = 'channel' and jc.reply_in_threads)))`;
  };
  // Idempotent send: a person's `clientId` is claimed with the message; a resend finds it taken.
  const clientId = person ? normalizeClientId(input.clientId) : null;
  // Where the message may go: no thread, or a top-level message of this channel (`thread_root` CTE checks it once).
  // Who may wake agents here: the person's `talk_to_agents` in this channel (ADR 0134).
  const audience = messageAudienceSql(input.orgId, input.channelId, userId);
  // Single-answer @everyone picked the channel lead (docs/adr/doug-0097-channel-lead-and-context.md §1): allow the
  // right hand when selected as lead even if it is not an explicit channel member.
  const everyoneLeadBy =
    everyoneShapeOf(input.meta)?.answer === "one" ? (everyoneShapeOf(input.meta)?.by ?? null) : null;
  const threadOk = threadId ? sql`exists (select 1 from thread_root)` : sql`true`;
  /**
   * A part that can find no row for this message (what decides it is known here: who writes it, where, whom it names,
   * whether it starts or reaches runs) is no rows of its columns: Postgres plans and starts nothing for it, and what
   * reads it reads no rows, as it would have. Its kept plan is started on every call, so each part costs every call
   * (docs/adr/doug-0143-built-in-database-keeps-its-statements.md).
   */
  const only = (on: boolean, part: SQL, columns: string) => (on ? part : sql.raw(`select ${columns} where false`));
  /**
   * SQL: the conversation is of one of `kinds` (`kindIs`), or of none of them (`kindIsNot`). With the kind the caller
   * read it is a constant, and the parts only another kind can find rows for are left out (`kindMay`): their rules (a
   * task's or a live file's readers, a DM's) cost every other conversation's plan otherwise, as in
   * `requireChannelAccess`.
   */
  const { kind } = options;
  const kindCheck = (kinds: string[], not: boolean) =>
    kind !== undefined
      ? sql.raw(String(kinds.includes(kind) !== not))
      : sql`exists (select 1 from ${channels} kc where kc.id = ${input.channelId}::uuid
          and kc.kind ${sql.raw(not ? "not in" : "in")} (${sql.raw(kinds.map((k) => `'${k}'`).join(", "))}))`;
  const kindIs = (...kinds: string[]) => kindCheck(kinds, false);
  // Give target lookup the same bounded head start as the approved action.
  // This is a scheduling hint only. The executor still validates the command and permissions.
  const pointLookup =
    person &&
    origin === "app" &&
    !threadId &&
    !files &&
    !media &&
    !mentions.length &&
    input.meta?.via === "call" &&
    input.meta.desktopUtterance === true &&
    typeof input.meta.liveSessionId === "string" &&
    typeof input.meta.desktopFocus === "string" &&
    localDesktopCommand(body, input.meta.desktopFocus);
  const kindIsNot = (...kinds: string[]) => kindCheck(kinds, true);
  const kindMay = (...kinds: string[]) => kind === undefined || kinds.includes(kind);
  const initialThreadBounds = threadId ? messagePartitionBounds([threadId]) : null;
  const quotedBounds =
    deliver && quotedMessageId && options.quotedRunId === undefined ? messagePartitionBounds([quotedMessageId]) : null;
  const executeInsert = async (threadBounds: MessagePartitionBounds | null) =>
    rowsOf<RawMessage>(
      await tx.execute(sql`with archived as (${only(
        speaker && threadId !== null,
        sql`
        -- An archived thread is read only for people and integration apps (ADR 0029); an agent's run already going still lands.
        select 1 from ${threads} th
        where ${speaker}::boolean and ${threadId}::uuid is not null and th.org_id = ${input.orgId}::uuid
          and th.root_message_id = ${threadId}::uuid and th.state = 'archived'`,
        "1",
      )}
      ), thread_root as (${only(
        threadId !== null,
        sql`
        -- Resolved once with UUIDv7 partition pruning (27 -> 1..2 partitions); reused by claimed/answered/steered/m/talkingTo.
        select r.author_agent_id from ${messages} r
        where r.id = ${threadId}::uuid and r.org_id = ${input.orgId}::uuid
          and r.channel_id = ${input.channelId}::uuid and r.thread_id is null
          ${messagesCreatedAtSql("r", threadBounds)}
        limit 1`,
        "null::uuid as author_agent_id",
      )}
      ), quoted_msg as (${only(
        deliver && quotedMessageId !== null && options.quotedRunId === undefined,
        sql`
        select qm.id, qm.agent_run_id from ${messages} qm
        where qm.org_id = ${input.orgId}::uuid and qm.id = ${quotedMessageId}::uuid
          ${messagesCreatedAtSql("qm", quotedBounds)}
        limit 1`,
        "null::uuid as id, null::uuid as agent_run_id",
      )}
      ), thread_last_agent as (${only(
        deliver && threadId !== null,
        sql`
        select lm.author_agent_id from ${messages} lm
        where lm.org_id = ${input.orgId}::uuid and lm.channel_id = ${input.channelId}::uuid
          and lm.thread_id = ${threadId}::uuid and lm.author_type = 'agent'
        order by lm.created_at desc limit 1`,
        "null::uuid as author_agent_id",
      )}
      ), claimed as (${only(
        clientId !== null,
        sql`
        -- Only when the message will be written (same checks as m): a refused send claims nothing.
        -- Taken already (a resend, or the same send racing): no row, so nothing below writes anything.
        insert into ${schema.messageClientIds} (org_id, user_id, client_id, message_id)
        select ${input.orgId}::uuid, ${userId}::text, ${clientId}::text, ${id}::uuid
        where ${clientId}::text is not null and ${threadOk} and not exists (select 1 from archived)
        on conflict do nothing
        returning message_id`,
        "null::uuid as message_id",
      )}
      ), fresh as (
        -- The write goes ahead: no client id, or this send claimed it.
        select 1 where ${clientId}::text is null or exists (select 1 from claimed)
      ), task_readers_named as (${only(
        mentions.length > 0 && kindMay("task", "file"),
        sql`
        -- A task's conversation (ADR 0145) and a live file's (ADR 0199) have no people in them: who is named there and
        -- sees the task, or reads the file, is mentioned.
        select om.user_id from ${schema.organizationMembers} om
        where om.org_id = ${input.orgId}::uuid and om.user_id is distinct from ${userId}
          and om.handle = any(${handles}::text[])
          and ${kindIs("task", "file")}
          and ${conversationReaderSql(sql`${input.channelId}::uuid`, sql`om.user_id`)}`,
        "null::text as user_id",
      )}
      ), muted as (${only(
        speaker && !mediaOnly && threadId !== null,
        sql`
        -- A mission's thread (ADR 0029): only its owner and those who can decide make its agent act.
        -- Anyone else addressing it starts nothing: the message becomes a suggestion.
        select mi.id as mission_id, mi.agent_id,
          not exists (select 1 from ${schema.missionParticipants} mo
            where mo.mission_id = mi.id and mo.user_id = ${userId}) as outsider
        from ${schema.missions} mi
        where ${speaker}::boolean and not ${mediaOnly}::boolean and ${threadId}::uuid is not null
          and mi.org_id = ${input.orgId}::uuid
          and mi.thread_root_id = ${threadId}::uuid and mi.status in ('proposed', 'active', 'paused', 'awaiting_close')
          and mi.owner_id is distinct from ${userId}
          and not exists (select 1 from ${schema.missionParticipants} mp
            where mp.mission_id = mi.id and mp.user_id = ${userId} and mp.role = 'decide')`,
        "null::uuid as mission_id, null::uuid as agent_id, null::boolean as outsider",
      )}
      ), everyone as (${only(
        everyone && kind !== "dm",
        sql`
        select 1 where ${everyone}::boolean
          and ${maySql(sql`${input.orgId}::uuid`, sql`${userId}::text`, "mention_everyone")}
          and ${kindIsNot("dm")}`,
        "1",
      )}
      ), ${audience.cte}, named as (${only(
        mentions.length > 0,
        sql`
        select a.id from ${agents} a
        where a.org_id = ${input.orgId}::uuid and a.archived_at is null
          and a.handle = any(${handles}::text[])
          and a.id is distinct from ${agentId}::uuid
          and (exists (select 1 from ${channelMembers} cm where cm.agent_id = a.id
              and cm.channel_id = ${input.channelId}::uuid)
            or ${rightHandReaches(sql`a`, sql`${input.channelId}::uuid`)})`,
        "null::uuid as id",
      )}
      ), everyone_agents as (${only(
        everyone,
        sql`
        -- The agents that answer this person here (the others aren't "blocked": nobody named them), the right hand
        -- only where it is a member (ADR 0137, addendum 2026-11-15), never one held (standing.ts: its run would only
        -- fail, as the router leaves it out).
        select a.id from ${agents} a
        join ${channelMembers} cm on cm.agent_id = a.id and cm.channel_id = ${input.channelId}::uuid
        where exists (select 1 from everyone) and a.org_id = ${input.orgId}::uuid and a.archived_at is null
          and a.operator_hold_at is null and a.id not in (select id from named)
          and ${audience.allows("a")}
        union
        select a.id from ${agents} a
        where exists (select 1 from everyone) and ${everyoneLeadBy}::uuid is not null and a.id = ${everyoneLeadBy}::uuid
          and a.org_id = ${input.orgId}::uuid and a.archived_at is null
          and a.operator_hold_at is null and a.id not in (select id from named)
          and ${rightHandReaches(sql`a`, sql`${input.channelId}::uuid`)}
          and ${audience.allows("a")}`,
        "null::uuid as id",
      )}
      ), mentioned as (
        select id from named union all select id from everyone_agents
      ), mentioned_people as (${only(
        mentions.length > 0 || everyone,
        sql`
        select om.user_id from ${schema.organizationMembers} om
        left join ${channelMembers} pcm on pcm.user_id = om.user_id and pcm.channel_id = ${input.channelId}::uuid
        where om.org_id = ${input.orgId}::uuid and om.user_id is distinct from ${userId}
          and ((pcm.id is not null and (om.handle = any(${handles}::text[]) or exists (select 1 from everyone)))
            -- Named, an administrator hears it from a channel they read without being in it (ADR 0151).
            or (om.handle = any(${handles}::text[])
              and ${kindIs("channel")}
              and ${maySql(sql`om.org_id`, sql`om.user_id`, "administrator")}))`,
        "null::text as user_id",
      )}
      ), answered as (${only(
        answers,
        sql`
        -- A person's quote of an agent's question card answers it, unless it is for someone else
        -- (docs/adr/doug-0152-task-scoped-cards.md). Where no card shows (WhatsApp, a bridged chat), their reply where the agent
        -- asked (same channel and thread) does.
        update ${agentQuestions} q set status = 'answered', answer = ${body}, answered_by_user_id = ${userId},
          answered_at = now()
        where ${answers}::boolean and q.status = 'open' and not exists (select 1 from archived)
          and exists (select 1 from fresh) and q.id = (
            select oq.id from ${agentQuestions} oq
            where oq.org_id = ${input.orgId}::uuid and oq.channel_id = ${input.channelId}::uuid
              and oq.status = 'open' and oq.expires_at > now()
              and (oq.requested_for_user_id is null or oq.requested_for_user_id = ${userId})
              and ${
                quotedMessageId
                  ? sql`oq.message_id = ${quotedMessageId}::uuid`
                  : sql`oq.thread_id is not distinct from ${threadId}::uuid
              -- In a channel's main timeline many talk at once: who it is for or who asked the agent answers it,
              -- or whoever addresses it.
              and (${threadId}::uuid is not null or oq.requested_for_user_id = ${userId}
                or not ${kindIs("channel")}
                -- Named: a mention of everyone is no answer to whatever each agent asked.
                or oq.agent_id in (select id from named)
                or exists (select 1 from ${agentRuns} ar join ${messages} tm on tm.id = ar.trigger_message_id
                  where ar.id = oq.run_id and tm.author_user_id = ${userId}))`
              }
            order by oq.created_at desc limit 1)
          and not ${forAnother(sql`q.agent_id`)}
          and q.agent_id not in (select agent_id from muted)
          and exists (select 1 from ${agents} qa where qa.id = q.agent_id and ${audience.allows("qa")})
          and ${threadOk}
        returning q.id, q.run_id, q.agent_id`,
        "null::uuid as id, null::uuid as run_id, null::uuid as agent_id",
      )}
      ), work_thread as (${only(
        startRuns && threadId !== null && kindMay("channel"),
        sql`
        -- A person's reply in the thread where an agent's background work posts (its anchor's, or the thread it was
        -- asked in) is for that agent, as a reply in a thread an agent works in always was: a reply turn of its own
        -- answers it now (ADR 0121 addendum 2026-11-06). In a DM the agent is addressed anyway. Naming a person there
        -- talks to them: the router decides.
        select distinct w.agent_id from ${schema.agentWorks} w
        join ${agents} wa on wa.id = w.agent_id and wa.archived_at is null
        where ${startRuns}::boolean and ${threadId}::uuid is not null and not exists (select 1 from mentioned)
          and not exists (select 1 from mentioned_people)
          and w.org_id = ${input.orgId}::uuid and w.channel_id = ${input.channelId}::uuid
          and w.status in ('live', 'queued')
          and ((w.own_thread and w.anchor_message_id = ${threadId}::uuid)
            or (not w.own_thread and w.home_thread_id = ${threadId}::uuid))
          and not ${forAnother(sql`w.agent_id`)}
          and ${kindIs("channel")}
          and ${audience.allows("wa")}`,
        "null::uuid as agent_id",
      )}
      ), task_agent as (${only(
        startRuns && kindMay("task"),
        sql`
        -- A task's conversation is a DM with the task's agent: what names nobody there is for it, an ok or a status
        -- line too ("feito", "pago"), never the router's to drop. Naming a person or quoting another agent goes to
        -- the router.
        select t.agent_id from (select ${taskAgentSql(sql`${input.channelId}::uuid`)} as agent_id) t
        where ${startRuns}::boolean and not exists (select 1 from mentioned)
          and not exists (select 1 from mentioned_people) and not exists (select 1 from task_readers_named)
          and (${quotedAgentId}::uuid is null or t.agent_id = ${quotedAgentId}::uuid)
          and ${kindIs("task")}`,
        "null::uuid as agent_id",
      )}
      ), addressed as (${only(
        startRuns,
        sql`
        select a.id as agent_id,
          case when exists (select 1 from mentioned) or a.id in (select agent_id from work_thread) then 'mention'
            else 'dm' end as trig,
          ${audience.allows("a")} as allowed
        from ${agents} a
        where ${startRuns}::boolean and a.org_id = ${input.orgId}::uuid and a.archived_at is null
          and (exists (select 1 from ${channelMembers} cm where cm.agent_id = a.id
              and cm.channel_id = ${input.channelId}::uuid)
            or ${rightHandReaches(sql`a`, sql`${input.channelId}::uuid`)})
          and a.id not in (select agent_id from answered)
          and a.id <> all(${referenced}::uuid[])
          and (a.id in (select id from mentioned) or a.id in (select agent_id from work_thread)
            or a.id in (select agent_id from task_agent)
            or (not exists (select 1 from mentioned) and not exists (select 1 from answered) and ${kindIs("dm")}))`,
        "null::uuid as agent_id, null::text as trig, null::boolean as allowed",
      )}
      ), answering as (
        -- Who can talk to the agent: the others get no run, only a notice for the sender.
        select agent_id, trig from addressed where allowed and agent_id not in (select agent_id from muted)
      ), cand_runs as (${only(
        deliver,
        sql`
        -- Candidate active runs in this channel, with one shared messages lookup for trigger/root metadata
        -- (reused by floor_runs, active, and held instead of expanding partitioned messages per predicate).
        select r.id, r.org_id, r.agent_id, r.channel_id, r.thread_root_id, r.trigger_message_id,
          r.reply_in_thread, r.status, r.created_at, r.waiting_machine_id, r.transcript, r.work_id,
          ra.archived_at as agent_archived_at,
          ra.busy_message_mode as agent_busy_mode,
          ${audience.allows("ra")} as can_talk,
          ${userId === null ? sql`true` : workingsOpenSql("ra", sql`${userId}::text`)} as workings_open,
          coalesce(rmsg.trigger_by_user, false) as trigger_by_user,
          coalesce(rmsg.trigger_by_app, false) as trigger_by_app,
          coalesce(rmsg.trigger_other_tab, false) as trigger_other_tab,
          coalesce(rmsg.root_asked_by_user, false) as root_asked_by_user,
          coalesce(rmsg.root_is_panel, false) as root_is_panel
        from ${agentRuns} r
        join ${agents} ra on ra.id = r.agent_id
        left join lateral (
          select
            ${userId !== null ? sql`bool_or(cm.id = r.trigger_message_id and cm.author_user_id = ${userId})` : sql`false`} as trigger_by_user,
            ${appId ? sql`bool_or(cm.id = r.trigger_message_id and cm.author_type = 'app' and cm.meta -> 'app' ->> 'id' = ${appId}::text)` : sql`false`} as trigger_by_app,
            ${tabLink ? sql`bool_or(cm.id = r.trigger_message_id and cm.meta ->> 'tabLink' <> ${tabLink})` : sql`false`} as trigger_other_tab,
            ${!threadId && !panelSession && userId !== null ? sql`bool_or(cm.id = r.thread_root_id and coalesce(cm.author_user_id, cm.meta -> 'turnThread' ->> 'askedBy') = ${userId})` : sql`false`} as root_asked_by_user,
            ${!threadId && !panelSession ? sql`bool_or(cm.id = r.thread_root_id and cm.meta ->> 'panelSession' = 'true')` : sql`false`} as root_is_panel
          from ${messages} cm
          where cm.org_id = ${input.orgId}::uuid
            and ${!threadId && !panelSession ? sql`cm.id = any(array[r.trigger_message_id, r.thread_root_id])` : sql`cm.id = r.trigger_message_id`}
        ) rmsg on true
        where ${deliver}::boolean and r.org_id = ${input.orgId}::uuid and r.channel_id = ${input.channelId}::uuid
          and not r.background
          and r.status in (${startRuns && threadId !== null ? sql`'queued', 'running', 'waiting_input', 'waiting_approval'` : sql`'queued', 'running', 'waiting_input'`})
          ${threadId !== null && !quotedMessageId ? sql`and r.thread_root_id = ${threadId}::uuid` : sql``}`,
        "null::uuid as id, null::uuid as org_id, null::uuid as agent_id, null::uuid as channel_id, null::uuid as thread_root_id, null::uuid as trigger_message_id, null::boolean as reply_in_thread, null::agent_run_status as status, null::timestamptz as created_at, null::uuid as waiting_machine_id, null::jsonb as transcript, null::uuid as work_id, null::timestamptz as agent_archived_at, null::text as agent_busy_mode, null::boolean as can_talk, null::boolean as workings_open, null::boolean as trigger_by_user, null::boolean as trigger_by_app, null::boolean as trigger_other_tab, null::boolean as root_asked_by_user, null::boolean as root_is_panel",
      )}
      ), floor_runs as (${only(
        startRuns && !threadId && deliver && kindMay("channel") && !panelSession,
        sql`
        -- The floor (a follow-up without @ in a channel's main timeline): it goes to the agent still
        -- answering this same person there (who asked it: askedBy), asked within the last minutes. Deterministic,
        -- no router. Only while one agent is at it: with two answering them (a question to each), the next message
        -- may be for one of them or both, so the router decides.
        select r.id, r.agent_id from cand_runs r
        where ${startRuns && !threadId}::boolean and ${deliver}::boolean and not exists (select 1 from mentioned)
          and r.status in ('queued', 'running') and ${joinsMain(sql`r`)}
          and r.root_asked_by_user
          and ${workKeepsThread(sql`r`)}
          and r.agent_id not in (select agent_id from answered)
          and r.agent_id not in (select agent_id from muted)
          and r.agent_id <> all(${referenced}::uuid[])
          and not ${forAnother(sql`r.agent_id`)}
          and r.created_at > now() - ${FLOOR_WINDOW_MS / 1000}::int * interval '1 second'
          and r.agent_archived_at is null
          and ${kindIs("channel")}
          and r.can_talk`,
        "null::uuid as id, null::uuid as agent_id",
      )}
      ), active as (${only(
        deliver,
        sql`
        -- One active run per agent and conversation: a new message goes to it instead of a second run.
        -- Addressed agents (mention, DM) with a run in this conversation, and, for a reply in a
        -- thread, an agent working in that thread the person talks to (talkingTo: no mention needed). A new
        -- message in the channel joins the agent's run that answers in the channel itself (not one in
        -- a thread's panel, a range thread or a mission), while it is queued or working (one waiting for
        -- an approval or an answer would hold the new request), or while it waits for its computer, its plan or its
        -- budget (one catch-up per conversation): two people calling Ada get one Ada.
        -- Background runs (a routine's) hold no conversation: a person's message never goes to one.
        -- Nor does a run waiting on an approval: the agent answers in a run of its own meanwhile
        -- (one waiting on a secret or a mission's decision hands it on after the insert: steering.ts).
        select distinct on (r.agent_id) r.id, r.agent_id,
          coalesce(r.agent_busy_mode, os.busy_message_mode, 'steer') as busy_mode
        from cand_runs r
        left join ${organizationSettings} os on os.org_id = r.org_id
        where ${deliver}::boolean
          and r.status in ('queued', 'running', 'waiting_input')
          -- A run from before the conversation's latest "Nova sessão" takes nothing new: the message starts its own.
          and ${inCurrentSession(sql`r`)}
          -- Background work (ADR 0121) never holds a person's message while it works: a reply turn answers it.
          and ${workTakesPersonMessage(sql`r`, userId)}
          -- An app's message reaches only a run started by that app's own message (ADR 0251).
          and ${appId ? sql`r.trigger_by_app` : sql`true`}
          and r.agent_id not in (select agent_id from answered)
          and r.agent_id not in (select agent_id from muted)
          and r.agent_id <> all(${referenced}::uuid[])
          -- A run waiting on a card takes only what quotes it: the card holds its task, not the conversation.
          and not ${cardHolds(sql`r`)}
          and ${sharesWorkings(sql`r`)}
          and (
            (r.agent_id in (select agent_id from answering)
              and (${joinsRun(sql`r`, { thread: sql`coalesce(${threadId}::uuid, ${id}::uuid)` })}
                -- In a DM the main timeline is one conversation; each thread (a mission's) is its own, so the
                -- agent works in both at once instead of one taking the other's messages.
                or ${
                  threadId
                    ? sql`false`
                    : sql`(${joinsMain(sql`r`)} and (${kindIs("dm")}
                or r.status in ('queued', 'running')
                or (r.status = 'waiting_input' and (r.waiting_machine_id is not null or ${waitsOnUsage(sql`r`)}))))`
                }))
            ${
              threadId
                ? sql`or (${joinsRun(sql`r`, { thread: sql`${threadId}::uuid` })}
              and ${talkingTo(sql`r`)}
              and r.can_talk)`
                : sql``
            }
            or (r.id in (select id from floor_runs) and (select count(distinct agent_id) from floor_runs) = 1)
            -- A quote of a card its run waits on, wherever it shows: that run reads it (the card's wait decides what it
            -- does: onMessageWhileWaiting).
            ${
              person && quotedMessageId
                ? sql`or (${parkedOnCard(sql`r`)} and ${quotesRun(sql`r`)}
              and not ${forAnother(sql`r.agent_id`)} and r.can_talk)`
                : sql``
            }
          )
        order by r.agent_id, r.created_at desc`,
        "null::uuid as id, null::uuid as agent_id, null::text as busy_mode",
      )}
      ), held as (${only(
        startRuns && deliver && threadId !== null,
        sql`
        -- A reply in a thread where the agent's run waits on an approval or, for a person's message that doesn't
        -- quote it, on any card (it takes nothing new): the agent answers it in a run of its own, as that run would
        -- have read it, and the card stays as it was.
        select distinct r.agent_id from cand_runs r
        where ${startRuns}::boolean and ${deliver}::boolean and ${threadId}::uuid is not null
          and r.thread_root_id = ${threadId}::uuid
          and (r.status = 'waiting_approval' or ${cardHolds(sql`r`)}
            or (r.status in ('queued', 'running', 'waiting_input') and not ${sharesWorkings(sql`r`)}))
          and r.agent_archived_at is null
          and r.agent_id not in (select agent_id from answered)
          and r.agent_id not in (select agent_id from muted)
          and r.agent_id <> all(${referenced}::uuid[])
          and ${talkingTo(sql`r`)}
          and r.can_talk`,
        "null::uuid as agent_id",
      )}
      ), steered as (${only(
        deliver,
        sql`
        -- Queued on the run only while it is still active: one that ended since (its unread messages
        -- already handed on) is never appended to; the message starts a run of its own below instead.
        -- In queue mode (docs/adr/doug-0091-steer-like-lab.md), a running run holds the message in
        -- after_message_ids so a fresh run answers it once the turn ends (unless steerNow).
        -- Same conditions as m (the message is written).
        update ${agentRuns} r set
          pending_message_ids = case
            when r.status = 'running' and (a.busy_mode = 'queue' or ${queueAfter}::boolean) and not ${steerNow}::boolean
              then r.pending_message_ids
            else array_append(r.pending_message_ids, ${id}::uuid)
          end,
          after_message_ids = case
            when r.status = 'running' and (a.busy_mode = 'queue' or ${queueAfter}::boolean) and not ${steerNow}::boolean
              then array_append(r.after_message_ids, ${id}::uuid)
            else r.after_message_ids
          end,
          updated_at = now()
        from active a where r.id = a.id
          and r.status in ('queued', 'running', 'waiting_input')
          and ${threadOk} and not exists (select 1 from archived) and exists (select 1 from fresh)
        returning r.id, r.agent_id`,
        "null::uuid as id, null::uuid as agent_id",
      )}
      ), m as (
        insert into ${messages} (id, created_at, org_id, channel_id, thread_id, author_type, author_user_id,
          author_agent_id, agent_run_id, hop, stretch_id, body, mentioned_agent_ids, mentioned_user_ids, meta, origin)
        select ${id}::uuid, coalesce(${input.createdAt?.toISOString() ?? null}::timestamptz, now()), ${input.orgId}::uuid, ${input.channelId}::uuid, ${threadId}::uuid,
          ${input.author.type}::author_type, ${userId}, ${agentId}::uuid, ${runId}::uuid,
          coalesce((select sr.hop from ${agentRuns} sr where sr.id = ${runId}::uuid), ${hop}),
          coalesce(${stretchId}::uuid, (select coalesce(sr.stretch_id, sr.trigger_message_id) from ${agentRuns} sr
            where sr.id = ${runId}::uuid)),
          ${body},
          coalesce((select array_agg(id) from mentioned), '{}'::uuid[]),
          coalesce((select array_agg(user_id) from (select user_id from mentioned_people
            union select user_id from task_readers_named) mp), '{}'::text[]),
          -- Only this statement says a message mentions everyone.
          (${JSON.stringify(localReport ? { ...input.meta, localReport: true } : (input.meta ?? {}))}::jsonb - 'mentionsEveryone' - 'everyoneAgentIds' - 'everyoneShape')
            || coalesce((select jsonb_build_object('mentionsEveryone', true)
                || jsonb_strip_nulls(jsonb_build_object('everyoneShape',
                  ${JSON.stringify(input.meta ?? {})}::jsonb -> 'everyoneShape')) from everyone), '{}'::jsonb)
            -- The agents only the mention of everyone woke: they may stay quiet (reply-policy.ts).
            || coalesce((select jsonb_build_object('everyoneAgentIds', jsonb_agg(id)) from everyone_agents
                having count(*) > 0), '{}'::jsonb)
            || ${channelNames.length > 0 ? channelRefsSql(input.orgId, input.channelId, channelNames) : sql`'{}'::jsonb`}
            || coalesce((select jsonb_build_object('answersQuestionId', id) from answered), '{}'::jsonb)
            -- For an agent's background work, answered by its own reply turn: nobody routes it again.
            || coalesce((select jsonb_build_object('forWork', true) from work_thread limit 1), '{}'::jsonb)
            -- For the task's agent, which answers it as in a DM: nobody routes it again.
            || coalesce((select jsonb_build_object('forTask', true) from task_agent
                where agent_id in (select agent_id from addressed)), '{}'::jsonb)
            -- Delivered to a task in progress: nobody routes it again (no second run).
            || coalesce((select jsonb_build_object('steeredRunIds', jsonb_agg(st.id)) from steered st
                having count(*) > 0), '{}'::jsonb)
            -- Addressed the mission's agent without the right to: a suggestion the owner decides.
            || coalesce((select jsonb_build_object('missionSuggestion',
                  jsonb_build_object('status', 'pending', 'missionId', mu.mission_id))
                from muted mu where mu.agent_id in (select agent_id from addressed)
                  -- A plain reply there by someone who takes no part: a suggestion too, so the owner sees it.
                  or (mu.outsider and not exists (select 1 from mentioned)) limit 1), '{}'::jsonb),
          ${origin}
        where ${threadOk}
          -- An archived thread is read only for people (ADR 0029); an agent's run already going still lands.
          and not exists (select 1 from archived)
          -- A resend (its client id already claimed) writes nothing.
          and exists (select 1 from fresh)
        returning *
      ), opened as (${only(
        runId !== null && threadId !== null,
        sql`
        -- What a run that answers under its trigger (ADR 0214 / 0261) first posts there opens that thread, as
        -- "Responder" does: from then on the channel shows one line for it.
        insert into ${threads} (id, org_id, channel_id, root_message_id, opened_by_reply_at)
        select gen_random_uuid(), m.org_id, m.channel_id, m.thread_id, m.created_at from m
        join ${agentRuns} orun on orun.id = m.agent_run_id and orun.reply_in_thread and orun.thread_root_id = m.thread_id
        on conflict (org_id, root_message_id) do update set opened_by_reply_at = excluded.opened_by_reply_at,
          updated_at = now()
          where ${threads}.opened_by_reply_at is null
        returning id`,
        "null::uuid as id",
      )}
      ), reopened as (${only(
        !mediaOnly && threadId !== null,
        sql`
        -- A person replying in a closed thread reopens it (one indexed update; no row = nothing to do), and so does
        -- an agent's reply in one that closed by itself when its run ended (closed by nobody). A GIF or a sticker
        -- alone doesn't, like a reaction.
        update ${threads} t set state = 'open', closed_by = null, closed_at = null, updated_at = now()
        where (${person}::boolean or t.closed_by is null) and not ${mediaOnly}::boolean and ${threadId}::uuid is not null
          and t.org_id = ${input.orgId}::uuid
          and t.root_message_id = ${threadId}::uuid and t.state = 'closed' and exists (select 1 from m)
        returning t.id`,
        "null::uuid as id",
      )}
      ), runs as (${only(
        startRuns,
        sql`
        insert into ${agentRuns} (id, org_id, agent_id, channel_id, thread_root_id, trigger_message_id, trigger, hop,
          stretch_id, reply_in_thread)
        select gen_random_uuid(), ${input.orgId}::uuid, an.agent_id, ${input.channelId}::uuid,
          coalesce(${threadId}::uuid, ${id}::uuid), ${id}::uuid, an.trig::agent_run_trigger, ${hop} + 1, ${id}::uuid,
          ${repliesInThreadSql(input.channelId, threadId, panelSession)}
        from (select agent_id, trig from answering
          union select agent_id, 'mention' from held where agent_id not in (select agent_id from answering)) an
        where exists (select 1 from m)
          and an.agent_id not in (select agent_id from steered)
        on conflict do nothing
        returning id, agent_id, reply_in_thread`,
        "null::uuid as id, null::uuid as agent_id, null::boolean as reply_in_thread",
      )}
      ), jobs as (
        insert into ${outbox} (id, org_id, kind, payload, dedupe_key, max_attempts)
        select gen_random_uuid(), ${input.orgId}::uuid, 'agent_run.execute', jsonb_build_object('runId', r.id)${pointLookup ? sql` || case when ${kindIs("dm")} then '{"pointLookup":true}'::jsonb else '{}'::jsonb end` : sql``},
          'agent_run.execute:' || r.id, 4 from runs r
        union all
        select gen_random_uuid(), ${input.orgId}::uuid, 'agent_run.execute', jsonb_build_object('runId', a.run_id),
          'agent_run.execute:' || a.run_id || ':question:' || a.id, 4 from answered a
        union all
        select gen_random_uuid(), ${input.orgId}::uuid, 'search.index',
          jsonb_build_object('kind', 'message', 'sourceId', m.id), 'search.index:message:' || m.id, 8 from m
          where not ${mediaOnly || localReport}::boolean
        union all
        select gen_random_uuid(), ${input.orgId}::uuid, 'message.posted', jsonb_build_object('messageId', m.id),
          'message.posted:' || m.id, 8 from m
          -- An agent's message without a mention goes to the router too: another agent may chime in (ADR 0034).
          -- A GIF or a sticker alone goes to nobody, an agent's silent one after its reply included (ADR 0091).
          where not ${mediaOnly || localReport}::boolean and (m.author_type = 'person' or cardinality(m.mentioned_agent_ids) > 0
            or m.hop < ${AGENT_CHIME_IN_MAX_HOP})
        union all
        -- In-app notifications: people mentioned, a reply in a thread, a person's DM, an agent's answer to whoever
        -- is behind its run (ADR 0071), a routine's report (it may have no mention and no run).
        select gen_random_uuid(), ${input.orgId}::uuid, 'notifications.message', jsonb_build_object('messageId', m.id),
          'notifications.message:' || m.id, 4 from m
          where not ${silent}::boolean and (cardinality(m.mentioned_user_ids) > 0 or m.thread_id is not null
            or m.agent_run_id is not null or m.meta -> 'routine' is not null
            or (m.author_type = 'person' and ${kindIs("dm")}))${
              input.author.type === "agent" && !localReport
                ? sql`
        union all
        -- An agent's message where an integration app reads, for the app's webhook (ADR 0251). Notices and a
        -- confidential thread's words never leave.
        select gen_random_uuid(), ${input.orgId}::uuid, ${INTEGRATION_DELIVERY_JOB},
          jsonb_build_object('appId', ia.id, 'messageId', m.id), ${INTEGRATION_DELIVERY_JOB} || ':' || ia.id || ':' || m.id,
          ${INTEGRATION_DELIVERY_ATTEMPTS}
        from m join ${schema.integrationAppChannels} iac on iac.channel_id = m.channel_id
        join ${schema.integrationApps} ia on ia.id = iac.app_id
        where m.body <> '' and ia.webhook_url is not null and ia.token_hash is not null
          and m.meta -> 'notice' is null and coalesce(m.meta ->> 'confidential', '') <> 'true'`
                : sql``
            }
        on conflict do nothing
        returning id
      ), assess as (${only(
        threadId !== null && !silent,
        sql`
        -- A reply: the thread's title and "resolved?" are assessed a while later (threads.assess);
        -- a newer reply's job takes over. An agent's silent sticker or GIF
        -- after its reply leaves it to the reply's own job (the assessment doesn't count it as newer).
        insert into ${outbox} (id, org_id, kind, payload, dedupe_key, max_attempts, next_attempt_at)
        select gen_random_uuid(), ${input.orgId}::uuid, 'threads.assess',
          jsonb_build_object('threadRootId', m.thread_id, 'messageId', m.id), 'threads.assess:' || m.id, 2,
          now() + ${THREAD_ASSESS_DELAY_MS / 1000}::int * interval '1 second'
        from m where m.thread_id is not null and not ${silent}::boolean
        on conflict do nothing
        returning id`,
        "null::uuid as id",
      )}
      )
      select m.*,
        coalesce((select json_agg(json_build_object('id', r.id, 'agentId', r.agent_id, 'replyInThread', r.reply_in_thread))
          from runs r), '[]'::json) as runs,
        coalesce((select json_agg(ad.agent_id) from addressed ad where not ad.allowed), '[]'::json) as blocked,
        coalesce((select json_agg(json_build_object('id', s.id, 'agentId', s.agent_id)) from steered s), '[]'::json)
          as steered,
        (select json_build_object('id', an.run_id, 'agentId', an.agent_id) from answered an limit 1) as answered,
        (select count(*) from jobs)::int as jobs,
        exists (select 1 from reopened) as reopened
      from m`),
    );
  let rows = await executeInsert(initialThreadBounds);
  let row = rows[0];
  if (!row) {
    // A resend (the response to the first send was lost): the message already written, nothing new.
    if (clientId && userId) {
      const sent = await sentWithClientId(tx, input.orgId, userId, clientId);
      if (sent) {
        const none = { runs: [], blocked: [], steered: [], answered: null, reopened: false };
        return { message: sent, ...none, duplicate: true };
      }
    }
    // Only on the failure path: tell an archived thread from a wrong thread id.
    if (threadId && speaker && (await isThreadArchived(tx, input.orgId, threadId))) {
      throw new ConflictError("This thread is archived: unarchive it to reply", "thread.archived");
    }
    // Safe fallback: when `threadId` points to a historical backdated root outside its UUIDv7 window,
    // `thread_root` was empty so every DML CTE wrote zero rows; retry unpruned once.
    if (initialThreadBounds !== null) {
      rows = await executeInsert(null);
      row = rows[0];
    }
  }
  if (!row) {
    throw new ValidationError("threadId must be a top-level message of this channel");
  }
  const message: Message = {
    id: row.id,
    createdAt: asDate(row.created_at) as Date,
    orgId: row.org_id,
    channelId: row.channel_id,
    threadId: row.thread_id,
    authorType: row.author_type,
    authorUserId: row.author_user_id,
    authorAgentId: row.author_agent_id,
    body: row.body,
    mentionedAgentIds: parseUuidArray(row.mentioned_agent_ids),
    mentionedUserIds: parseUuidArray(row.mentioned_user_ids),
    hop: row.hop,
    stretchId: row.stretch_id,
    agentRunId: row.agent_run_id,
    meta: parseJson(row.meta, {}),
    origin: row.origin,
    editedAt: asDate(row.edited_at),
    deletedAt: asDate(row.deleted_at),
  };
  // `[[…]]` links become backlinks of the pages they name (ADR 0023).
  if (body.includes("[[")) {
    await syncWikiLinks(tx, input.orgId, { type: "message", id: message.id, channelId: input.channelId }, body);
  }
  const createdRuns = parseJson(row.runs, [] as { id: string; agentId: string; replyInThread: boolean }[]);
  const steeredRuns = parseJson(row.steered ?? null, [] as { id: string; agentId: string }[]);
  if (cachesEnabled() && !("rollback" in tx)) {
    caches.recentMessages.set(`${message.orgId}:${message.id}`, message);
    if (message.meta.readOutside === true) markOrgResource(message.orgId, "readOutsideMessages");
    if (message.body.includes("card=")) markOrgResource(message.orgId, "portalCardLinks");
    if ((message.meta.notice as { kind?: unknown } | undefined)?.kind === "follow_up") {
      markOrgResource(message.orgId, "followUps");
    }
    if (steeredRuns.length > 0) markOrgResource(message.orgId, "steeredMessages");
    for (const r of createdRuns) {
      caches.runHeaders.set(`actor:${r.id}`, { agentId: r.agentId, routineId: null });
    }
  }
  return {
    message,
    runs: createdRuns,
    blocked: parseJson(row.blocked ?? null, [] as string[]),
    steered: steeredRuns,
    answered: parseJson<{ id: string | null; agentId: string } | null>(row.answered ?? null, null),
    reopened: row.reopened === true || (row.reopened as unknown) === "t",
    duplicate: false,
  };
}

/** The message this person already sent with this `clientId` (a resend's lookup). */
async function sentWithClientId(db: Executor, orgId: string, userId: string, clientId: string) {
  const { messageClientIds } = schema;
  const [claim] = await db
    .select({ messageId: messageClientIds.messageId })
    .from(messageClientIds)
    .where(
      and(
        eq(messageClientIds.orgId, orgId),
        eq(messageClientIds.userId, userId),
        eq(messageClientIds.clientId, clientId),
      ),
    );
  if (!claim) return null;
  const message = await getMessage(db, orgId, claim.messageId);
  // Claimed, but the message is gone: it was sent; never write it twice.
  if (!message) throw new ConflictError("This message was already sent", "message.already_sent");
  return message;
}

/**
 * "Responder" opened this thread at this reply: its row says when (made here when the thread had
 * none); replies from then on leave the channel's timeline. True when it wasn't marked before, so
 * the channel hears about it once.
 */
async function markOpenedByReply(db: Database, reply: Message, userId: string): Promise<boolean> {
  if (!reply.threadId) return false;
  const marked = await db
    .insert(threads)
    .values({
      orgId: reply.orgId,
      channelId: reply.channelId,
      rootMessageId: reply.threadId,
      openedByReplyAt: reply.createdAt,
      createdBy: userId,
    })
    .onConflictDoUpdate({
      target: [threads.orgId, threads.rootMessageId],
      set: { openedByReplyAt: reply.createdAt, updatedAt: new Date() },
      setWhere: isNull(threads.openedByReplyAt),
    })
    .returning({ id: threads.id });
  return marked.length > 0;
}

/**
 * A person posts in a channel: org membership, channel membership and the
 * `post` permission are checked, then message + outbox event commit together,
 * then the message is published to real-time subscribers.
 */
/**
 * A resend's answer: the message already written. Its runs, receipts and jobs went out with the first send;
 * only `message.created` goes again (idempotent), in case the first send died before publishing it.
 */
async function resendView(deps: { db: Database; pubsub: PubSub }, orgId: string, message: Message) {
  const [view] = (await withWikiLinks(deps.db, orgId, [messageView(message)])) as [MessageView];
  await publishMessageCreated(deps.pubsub, view, { orgId });
  return view;
}

export async function postPersonMessage(
  /**
   * `judge`: narrow shared-channel check (`isMessageForSomeoneElse`, docs/adr/doug-0091-steer-like-lab.md) and wait
   * intent (`handoffReplyIntent`). None = never releases unmentioned messages or classifies wait replies.
   * `gifs`: the server's GIF provider (ADR 0091; none = no GIFs).
   */
  deps: { db: Database; pubsub: PubSub; judge?: Judge; gifs?: GifProvider | null },
  userId: string,
  orgId: string,
  channelId: string,
  input: {
    body: string;
    threadId?: string | null;
    clientId?: string | null;
    /** Server-side attachments (e.g. `{ issueId }` when asking an agent to implement an issue). */
    meta?: Record<string, unknown>;
    /** Quote reply: the message this one answers (same channel; in a thread, that thread). Stored as `meta.replyTo`. */
    replyTo?: string | null;
    /** Files (artifact ids) uploaded for this message, or files of this channel. Stored as `meta.artifacts`. */
    attachments?: string[];
    /**
     * Sent from the thread panel ("Responder"): from this reply on, the thread's replies live in the
     * panel and the channel shows one line (`threads.opened_by_reply_at`). Needs `threadId`.
     */
    openThread?: boolean;
    /**
     * "Parar e mandar": when the message goes into an agent's task in progress, its current model
     * call stops and it reads the message now (instead of at its next step).
     */
    steer?: "now";
    /** A GIF or an agent's sticker (ADR 0091), looked up here and stored as `meta.media`; `body` may be empty. */
    media?: MessageMediaInput;
    /**
     * In a live file's conversation (ADR 0199): what the person had selected in the file, stored as `meta.liveRef`
     * with the file's kind and title. Only that conversation's own file (`message.live_ref` otherwise).
     */
    liveRef?: { artifactId: string; selection?: LiveAskSelection } | null;
    /**
     * With `liveRef`: the message is a comment on that part of the file, which the agent it names carries out
     * (docs/adr/doug-0152-comments-the-agent-carries-out.md). Stored as `meta.comment` ({ state: "open" }).
     */
    comment?: boolean;
    /**
     * The web page open beside the conversation, sent from the browser extension
     * (docs/adr/doug-0078-browser-extension.md) or visual annotation mode (docs/adr/doug-0087-browser-annotation-mode.md):
     * checked and cut by `cleanPageRef`, stored as `meta.page`.
     */
    page?: PageRefInput | null;
    /**
     * The Google Docs, Sheets or Slides file currently open in the side panel beside the conversation:
     * validated by `cleanGoogleFileRef`, stored as `meta.googleFile`.
     */
    googleFile?: OpenGoogleFileInput | null;
    /**
     * An element or region pointed at on the person's screen from the desktop floating overlay:
     * checked and cut by `cleanScreenRef`, stored as `meta.screen`.
     */
    screen?: ScreenRefInput | null;
    /**
     * Typed in the DougBot panel of the person's own Chrome (docs/adr/doug-0079-person-browser.md, addendum
     * 2026-12-07): stored as `meta.fromBrowser`, read by the agent as "do this turn's web work in their browser".
     */
    fromBrowser?: boolean;
    /**
     * The panel it was typed in (its tab link's id, docs/adr/doug-0079-person-browser.md, addendum 2026-12-11): only
     * with `fromBrowser`, stored as `meta.tabLink`, so the run acts in that panel's tab and no other.
     */
    tabLink?: string;
    /**
     * Starts a session of the DougBot panel (docs/adr/doug-0079-person-browser.md, addendum 2026-12-11): only with
     * `fromBrowser` and on a new message (no `threadId`), stored as `meta.panelSession`; the session is the thread under
     * it.
     */
    panelSession?: boolean;
    /**
     * The session an agent opened in a new tab and the person let open (`openPanelSessions`, addendum 2026-12-11): the
     * one-use token of that offer, only with `panelSession`; stored as `meta.openedBy` (the agent and its run).
     */
    openedSession?: string;
    /**
     * The panel's QA mode (docs/adr/doug-0079-person-browser.md, addendum 2026-12-09): only with `fromBrowser`, stored
     * as `meta.qa`, read by the agent as "test what this names in their browser, then report" (`qaModeLine`).
     */
    qa?: boolean;
    /**
     * How it reached the server (ADR 0250): `app` by default, for what the person typed in DougBot's own apps. Nothing
     * the server decides to say on its own goes here: that is a notice to the agent (`deliverNotice`), never a message
     * in a person's name.
     */
    origin?: "app" | "mcp" | "surface" | "whatsapp";
  },
  /**
   * `place`: the conversation and this person's keys there, when the caller already let them speak in it without
   * reading it: a review's decision, which every member makes (docs/adr/doug-0014-review-for-everyone.md). Never from
   * a request. Default: checked here.
   */
  options: {
    place?: Awaited<ReturnType<typeof requireChannelAccess>>;
    /** Bind a live command to the durable message before publishing any chat events. */
    onCommitted?: (messageId: string) => void;
  } = {},
): Promise<MessageView> {
  // One access check (membership + channel) instead of two round trips. It reads a workspace being deleted; posting
  // there is refused here too, for what posts without the API (a voice note's job).
  const { channel, membership, workspace } =
    options.place ?? (await requireChannelAccess(deps.db, userId, orgId, channelId));
  const closed = closedRefusal(membership.standing);
  if (closed) throw closed;
  if (!can(membership, "post")) throw postRefusal(workspace);
  // A person's DM with someone who blocked them, or whom they blocked, is closed (docs/adr/doug-0120-report-and-block.md).
  if (channel.kind === "dm") await assertNoBlockInDm(deps.db, orgId, userId, channel.dmKey);
  // A task's conversation (ADR 0145): an agent mentioned there that sees the task joins it, so the mention wakes it,
  // and so does the task's agent, which answers what names nobody there (`taskAgentSql`).
  if (channel.kind === "task") {
    await admitTaskAgents(deps.db, orgId, channelId, {
      handles: await currentHandles(deps.db, orgId, parseMentionHandles(input.body)),
      taskAgent: true,
    });
  }
  // A live file's conversation (ADR 0199): an agent mentioned there joins it when it may work on the file.
  if (channel.kind === "file") {
    await admitFileAgents(deps.db, orgId, channelId, {
      handles: await currentHandles(deps.db, orgId, parseMentionHandles(input.body)),
    });
  }
  if (input.liveRef && channel.kind !== "file") {
    throw new ValidationError("Only a message in a live file's conversation points at the file", "message.live_ref");
  }
  const liveRef = input.liveRef ? await liveRefFor(deps.db, orgId, channelId, input.liveRef) : null;
  if (input.comment && !liveRef) {
    throw new ValidationError("A comment points at part of a live file", "message.comment");
  }
  const comment = input.comment && liveRef ? OPEN_COMMENT : null;
  const page = input.page ? cleanPageRef(input.page) : null;
  const googleFile = input.googleFile ? cleanGoogleFileRef(input.googleFile) : null;
  const screen = input.screen ? cleanScreenRef(input.screen) : null;
  // Only what the person typed in DougBot's own apps can say it came from their browser.
  const fromBrowser = input.fromBrowser === true && (input.origin ?? "app") === "app";
  const qa = fromBrowser && input.qa === true;
  const tabLink =
    fromBrowser && typeof input.tabLink === "string" && /^[0-9a-f-]{36}$/i.test(input.tabLink)
      ? input.tabLink
      : undefined;
  const panelSession = fromBrowser && input.panelSession === true && !input.threadId;
  const clientId = normalizeClientId(input.clientId);
  // A resend found before the judge call (no cost again); a resend racing the first send is caught by the insert.
  const resent = clientId ? await sentWithClientId(deps.db, orgId, userId, clientId) : null;
  if (resent) return resendView(deps, orgId, resent);
  // Quote, files and media: checked and resolved here, so the run's context reads them from the meta (no query there).
  const [replyResolved, files, media] = await Promise.all([
    input.replyTo ? replyRefFor(deps.db, orgId, channelId, input.replyTo, input.threadId) : null,
    input.attachments?.length ? attachmentRefsFor(deps.db, userId, orgId, channelId, input.attachments) : null,
    input.media ? resolveMedia(deps, orgId, input.media) : null,
  ]);
  const replyTo = replyResolved?.ref ?? null;
  // The agent's offer is spent only once the message is sure to be written: a refused send keeps it for the retry.
  const openedBy =
    panelSession && input.openedSession
      ? await takeOpenedSession(deps.db, { orgId, userId, token: input.openedSession })
      : null;
  // Several agents mentioned / mention of everyone: classify in parallel when a judge is present.
  const [addressees, everyone] = await Promise.all([
    deps.judge
      ? classifyAddressees(deps.db, deps.judge, { orgId, channelId, userId, body: input.body })
      : Promise.resolve(null),
    deps.judge && channel.kind !== "dm"
      ? classifyEveryone(deps.db, deps.judge, { orgId, channelId, userId, body: input.body })
      : Promise.resolve(null),
  ]);
  const referencedIds = [...new Set([...(addressees?.referenced ?? []), ...(everyone?.referenced ?? [])])];
  const meta =
    replyTo ||
    files ||
    media ||
    referencedIds.length > 0 ||
    everyone ||
    liveRef ||
    page ||
    googleFile ||
    screen ||
    fromBrowser
      ? {
          ...(input.meta ?? {}),
          ...(liveRef ? { liveRef } : {}),
          ...(comment ? { comment } : {}),
          ...(page ? { page } : {}),
          ...(googleFile ? { googleFile } : {}),
          ...(screen ? { screen } : {}),
          ...(fromBrowser ? { fromBrowser: true } : {}),
          ...(tabLink ? { tabLink } : {}),
          ...(panelSession ? { panelSession: true } : {}),
          ...(openedBy ? { openedBy } : {}),
          ...(qa ? { qa: true } : {}),
          ...(replyTo ? { replyTo } : {}),
          ...(files ? { artifacts: files } : {}),
          ...(media ? { media } : {}),
          ...(referencedIds.length > 0 ? { referencedAgentIds: referencedIds } : {}),
          ...(everyone ? { everyoneShape: everyone.shape } : {}),
        }
      : input.meta;
  // One statement: the message, its jobs, and the runs of agents that will surely answer.
  // A resend with the same `clientId` (the first response was lost) gets the message already written.
  const { message, runs, blocked, steered, answered, reopened, duplicate } = await insertMessageWithRuns(
    deps.db,
    {
      orgId,
      channelId,
      threadId: input.threadId,
      author: { type: "person", userId },
      body: input.body,
      origin: input.origin ?? "app",
      clientId,
      meta:
        clientId || meta || input.steer === "now"
          ? {
              ...(meta ?? {}),
              ...(clientId ? { clientId } : {}),
              // A computer brain can't drop a turn halfway: its task stops and starts again from this message.
              ...(input.steer === "now" ? { steerNow: true } : {}),
            }
          : undefined,
    },
    // Panel requests need their own trigger, even with a question or another run open.
    {
      startRuns: true,
      kind: channel.kind,
      deliver: !input.meta?.googleDoc && !input.meta?.googleSlides,
      ...(replyResolved ? { quotedRunId: replyResolved.agentRunId } : {}),
    },
  );
  if (duplicate) return resendView(deps, orgId, message);
  markRunsStarted(message.id);
  options.onCommitted?.(message.id);
  const [view] = (await withWikiLinks(deps.db, orgId, [messageView(message)])) as [MessageView];
  if (cachesEnabled() && !message.threadId) {
    const isPlainTopLevel =
      !addressees &&
      message.meta.mentionsEveryone !== true &&
      runs.length === 0 &&
      blocked.length === 0 &&
      steered.length === 0 &&
      !answered &&
      message.mentionedAgentIds.length === 0 &&
      !message.meta.replyTo &&
      !message.body.includes("[[") &&
      fileIdsOf(message.meta).length === 0;
    if (isPlainTopLevel) {
      appendChannelLatestView(orgId, channelId, view);
    } else {
      invalidateChannelLatest(orgId, channelId);
    }
  }
  // Right after the commit, before any routing: the sender's optimistic copy reconciles by `clientId`.
  await publishMessageCreated(deps.pubsub, view, { orgId });
  // One decision per message: the named agents' when there are several, else the mention of everyone's.
  const decision = addressees ?? (message.meta.mentionsEveryone === true ? everyone : null);
  if (decision) await recordAddressees(deps.db, message, decision);
  // People mentioned by handle hear about it on their own topic (notifications).
  if (message.mentionedUserIds.length > 0) {
    await Promise.all(
      message.mentionedUserIds.map((mentioned) =>
        publishUserEvent(deps.pubsub, orgId, mentioned, {
          type: "mention",
          channelId,
          messageId: message.id,
          threadId: message.threadId,
          byUserId: userId,
        }),
      ),
    );
  }
  if (input.openThread && message.threadId && (await markOpenedByReply(deps.db, message, userId))) {
    await publishChannelEvent(deps.pubsub, {
      type: "thread.updated",
      channelId,
      threadId: message.threadId,
      change: "created",
    });
  }
  if (reopened && message.threadId) {
    await publishChannelEvent(deps.pubsub, {
      type: "thread.updated",
      channelId,
      threadId: message.threadId,
      change: "reopened",
      state: "open",
    });
  }
  const answers = message.meta.answersQuestionId;
  if (typeof answers === "string") await afterReplyAnswered(deps, orgId, answers);
  // Agents this person can't talk to: no run; only they hear why ("Theo only replies to …").
  if (blocked.length > 0) {
    view.notices = await notifyBlocked(deps, orgId, userId, {
      agentIds: blocked,
      channelId,
      threadId: message.threadId,
      messageId: message.id,
    });
  }
  // Delivered to the agent's task in progress: it reads it at its next step, now, or wakes from a wait.
  if (steered.length > 0) {
    await afterSteered(deps, {
      orgId,
      userId,
      channelId,
      message,
      runIds: steered.map((s) => s.id),
      now: input.steer === "now",
    });
  }
  // Receipts: who answers it — new runs, the task in progress it was steered into, the run its
  // answer resumes — and the mentioned agents that won't. Nothing else routes this message.
  const answering = [
    ...runs.map((r) => ({ agentId: r.agentId, runId: r.id })),
    ...steered.map((s) => ({ agentId: s.agentId, runId: s.id })),
    ...(answered ? [{ agentId: answered.agentId, runId: answered.id }] : []),
  ].filter((r, i, all) => all.findIndex((o) => o.agentId === r.agentId) === i);
  const picked = new Set(answering.map((r) => r.agentId));
  const referenced = referencedOf(message.meta).filter((id) => !picked.has(id));
  const wontAnswer =
    message.mentionedAgentIds.length > 0
      ? message.mentionedAgentIds.filter((id) => !picked.has(id) && !referenced.includes(id))
      : [];
  const hint = runs.length ? generationHint(message.body) : undefined;
  const tailEvents: Promise<unknown>[] = [];
  if (answering.length > 0 || wontAnswer.length > 0 || referenced.length > 0) {
    tailEvents.push(
      publishChannelEvent(deps.pubsub, {
        type: "message.routed",
        channelId,
        messageId: message.id,
        seenBy: [...new Set([...message.mentionedAgentIds, ...picked])],
        pickedBy: [...picked],
        runs: answering.flatMap((r) => (r.runId ? [{ agentId: r.agentId, runId: r.runId }] : [])),
        ...(wontAnswer.length > 0 ? { blocked: wontAnswer } : {}),
        ...(referenced.length > 0 ? { referenced } : {}),
        strategy: channel.kind === "dm" && message.mentionedAgentIds.length === 0 ? "dm" : "mention",
      }),
    );
  }
  for (const run of runs) {
    tailEvents.push(
      publishChannelEvent(deps.pubsub, {
        type: "agent.thinking",
        channelId,
        threadId: run.replyInThread ? message.id : message.threadId,
        agentId: run.agentId,
        runId: run.id,
        ...hint,
      }),
    );
  }
  if (tailEvents.length > 0) await Promise.all(tailEvents);
  return view;
}

/** Above this "the person asks this agent to act now" probability, a mentioned agent gets a run. */
export const ADDRESSEE_THRESHOLD = 0.5;
/** Below the threshold, the top score must reach this to count as a lead (Jev's yes is often 0.2–0.4). */
export const ADDRESSEE_LEAD_MIN = 0.15;

/**
 * Who acts, from each mentioned agent's score. Above the threshold: those. Otherwise a
 * calibrated judge (Jev) still separates them: the leader acts with whoever scores at least
 * half of it ("@atlas, ask @ada to…" scores 0.3 vs 0.06: only Atlas). No lead (all near zero,
 * or close to each other below the lead minimum): everyone mentioned acts, as before.
 */
export function pickAddressees(scores: { agentId: string; score: number }[]) {
  const above = scores.filter((s) => s.score >= ADDRESSEE_THRESHOLD).map((s) => s.agentId);
  if (above.length) return above;
  const top = Math.max(0, ...scores.map((s) => s.score));
  if (top < ADDRESSEE_LEAD_MIN) return scores.map((s) => s.agentId);
  return scores.filter((s) => s.score >= top / 2).map((s) => s.agentId);
}

/** The classification waits at most this long before the post goes on as before (everyone mentioned acts). */
export const ADDRESSEE_TIMEOUT_MS = 2500;

export interface AddresseeDecision {
  strategy: string;
  scores: { agentId: string; score: number }[];
  /** Mentioned agents that get a run. */
  addressees: string[];
  /** Mentioned agents that are only referenced: no run. */
  referenced: string[];
  /** Stored as the decision's reason; default: how many are only referenced. */
  reason?: string;
  error?: string;
}

/**
 * A person's message that mentions two or more agents of the channel: which
 * of them is the person asking to act now, and which are only part of the
 * request ("@atlas, when an error comes in ask @ada to analyze it": Atlas
 * acts; Ada is referenced and keeps the message as context only). The judge
 * scores each mentioned agent; code applies the threshold. Fail-open: one
 * mention, no judge, an error, a timeout, or nobody above the threshold
 * keeps today's behaviour (every mentioned agent acts). Null when there was
 * nothing to classify.
 */
export async function classifyAddressees(
  db: Executor,
  judge: Judge,
  input: { orgId: string; channelId: string; userId: string; body: string },
  options: { timeoutMs?: number } = {},
): Promise<AddresseeDecision | null> {
  const handles = await currentHandles(db, input.orgId, parseMentionHandles(input.body));
  if (handles.length < 2) return null;
  const targets = await db
    .select({ id: agents.id, handle: agents.handle, name: agents.name, role: agents.role })
    .from(agents)
    .innerJoin(
      channelMembers,
      and(eq(channelMembers.agentId, agents.id), eq(channelMembers.channelId, input.channelId)),
    )
    .where(and(eq(agents.orgId, input.orgId), inArray(agents.handle, handles), isNull(agents.archivedAt)));
  if (targets.length < 2) return null;
  const everyone = targets.map((t) => t.id);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const [author] = await db
      .select({ name: schema.users.name })
      .from(schema.users)
      .where(eq(schema.users.id, input.userId));
    const judged = await Promise.race([
      personMentionAddressees(judge, {
        orgId: input.orgId,
        body: input.body,
        author: author?.name ?? "a person",
        targets: targets.map((t) => ({ agentId: t.id, handle: t.handle, name: t.name, role: t.role || null })),
      }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("addressees: timed out")), options.timeoutMs ?? ADDRESSEE_TIMEOUT_MS);
      }),
    ]);
    const scores = targets.map((t) => ({ agentId: t.id, score: judged.get(t.id) ?? 0 }));
    const addressees = pickAddressees(scores);
    return {
      strategy: `addressees-${judge.nameFor?.(input.orgId) ?? judge.name}`,
      scores,
      addressees,
      referenced: everyone.filter((id) => !addressees.includes(id)),
    };
  } catch (error) {
    return {
      strategy: `addressees-${judge.nameFor?.(input.orgId) ?? judge.name}`,
      scores: everyone.map((agentId) => ({ agentId, score: 0 })),
      addressees: everyone,
      referenced: [],
      error: error instanceof Error ? error.message.slice(0, 300) : String(error),
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** The addressee decision, for audit (`routing_decisions`; never fails the post). */
async function recordAddressees(db: Database, message: Message, d: AddresseeDecision) {
  await db
    .insert(schema.routingDecisions)
    .values({
      orgId: message.orgId,
      channelId: message.channelId,
      messageId: message.id,
      strategy: d.strategy,
      candidates: d.scores,
      selectedAgentIds: d.addressees,
      reason:
        d.reason ??
        (d.referenced.length > 0 ? `referenced only: ${d.referenced.length}` : "every mentioned agent acts"),
      error: d.error ?? null,
    })
    .onConflictDoNothing()
    .catch(() => undefined);
}

/** `meta.everyoneShape`: how the agents answer a person's mention of everyone (`classifyEveryone`). */
export interface EveryoneShapeMeta {
  answer: EveryoneAnswer;
  /** `one`: the agent that answers for all of them; the others only read it. */
  by?: string;
}

export const everyoneShapeOf = (meta: Record<string, unknown> | null | undefined): EveryoneShapeMeta | null => {
  const v = meta?.everyoneShape as Partial<EveryoneShapeMeta> | undefined;
  if (!v || (v.answer !== "one" && v.answer !== "each" && v.answer !== "none")) return null;
  return { answer: v.answer, ...(typeof v.by === "string" ? { by: v.by } : {}) };
};

/**
 * A person's @todos (outside a DM, with `mention_everyone`): the agents it would wake (the same set as the insert's
 * `everyone_agents`), judged once before the insert. `one`: only the best placed agent runs, as a plain mention it owes
 * an answer to, and the others are referenced (they read it, no run); an agent also named answers instead. `none`:
 * nobody runs. `each`: every one may answer, as before. Fail-open is `one` with the agent that joined the
 * conversation first: five answers to one question are the worse failure. Null when there is nothing to judge.
 */
export async function classifyEveryone(
  db: Executor,
  judge: Judge,
  input: { orgId: string; channelId: string; userId: string; body: string },
  options: { timeoutMs?: number } = {},
): Promise<(AddresseeDecision & { shape: EveryoneShapeMeta }) | null> {
  if (!mentionsEveryone(withoutQuotes(input.body))) return null;
  const handles = `{${(await currentHandles(db, input.orgId, parseMentionHandles(input.body))).join(",")}}`;
  const inChannel = { channelId: sql`${input.channelId}::uuid` };
  const targets = rowsOf<{ id: string; handle: string; name: string; role: string | null }>(
    await db.execute(sql`select a.id, a.handle, a.name, a.role from ${agents} a
      join ${channelMembers} cm on cm.agent_id = a.id and cm.channel_id = ${input.channelId}::uuid
      where a.org_id = ${input.orgId}::uuid and a.archived_at is null and a.operator_hold_at is null
        and a.handle <> all(${handles}::text[])
        and exists (select 1 from ${channels} ec where ec.id = ${input.channelId}::uuid and ec.kind <> 'dm')
        and ${maySql(sql`${input.orgId}::uuid`, sql`${input.userId}::text`, "mention_everyone")}
        and ${audienceSql("a", sql`${input.userId}::text`, inChannel)}
      order by cm.created_at, a.id`),
  );
  const [first] = targets;
  if (!first) return null;
  const named =
    rowsOf(
      await db.execute(sql`select 1 from ${agents} a
        where a.org_id = ${input.orgId}::uuid and a.archived_at is null and a.handle = any(${handles}::text[])
          and (exists (select 1 from ${channelMembers} cm where cm.agent_id = a.id
              and cm.channel_id = ${input.channelId}::uuid)
            or ${rightHandReaches(sql`a`, sql`${input.channelId}::uuid`)})
        limit 1`),
    ).length > 0;
  const ids = targets.map((t) => t.id);
  const leadId = await resolveChannelLead(db as Database, {
    orgId: input.orgId,
    channelId: input.channelId,
    authorUserId: input.userId,
    candidates: targets.map((t) => ({ id: t.id })),
  });
  const decide = (answer: EveryoneAnswer, best: string, error?: string) => {
    const chosen = answer === "one" && !named ? (leadId ?? best) : null;
    const runs = answer === "each" ? ids : chosen ? [chosen] : [];
    const scoreIds = chosen && !ids.includes(chosen) ? [...ids, chosen] : ids;
    return {
      strategy: `everyone-${judge.nameFor?.(input.orgId) ?? judge.name}`,
      scores: scoreIds.map((agentId) => ({ agentId, score: runs.includes(agentId) ? 1 : 0 })),
      addressees: runs,
      referenced: ids.filter((id) => !runs.includes(id)),
      reason: `everyone: ${answer}${named ? " (an agent named too)" : chosen && chosen === leadId ? " (channel lead)" : ""}`,
      shape: { answer, ...(chosen ? { by: chosen } : {}) },
      ...(error ? { error } : {}),
    };
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const [author] = await db
      .select({ name: schema.users.name })
      .from(schema.users)
      .where(eq(schema.users.id, input.userId));
    const judged = await Promise.race([
      everyoneShape(judge, {
        orgId: input.orgId,
        body: input.body,
        author: author?.name ?? "a person",
        targets: targets.map((t) => ({ agentId: t.id, handle: t.handle, name: t.name, role: t.role || null })),
      }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("everyone: timed out")), options.timeoutMs ?? ADDRESSEE_TIMEOUT_MS);
      }),
    ]);
    return decide(judged.answer ?? "one", judged.best ?? first.id, judged.answer ? undefined : "everyone: no answer");
  } catch (error) {
    return decide("one", first.id, error instanceof Error ? error.message.slice(0, 300) : String(error));
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * A person's GIF or sticker (ADR 0091), looked up here: a GIF at the workspace's rating with the provider's own
 * title and size, a sticker of an agent of this workspace. What the app sent is never stored as it came.
 */
async function resolveMedia(
  deps: { db: Database; gifs?: GifProvider | null },
  orgId: string,
  input: MessageMediaInput,
): Promise<MessageMedia> {
  const settings = await mediaSettings(deps.db, orgId);
  const notFound = () => new ValidationError("That GIF or sticker isn't available", "message.media_not_found");
  if (input.kind === "gif") {
    // A provider without a key now (`available()`) is none: GIFs come back once the server's owner adds one.
    const gifs = deps.gifs?.available() ? deps.gifs : null;
    if (!gifs || !settings.gifs) throw new ValidationError("GIFs are off in this workspace", "message.media_off");
    if (!GIF_ID_PATTERN.test(input.id)) throw notFound();
    const gif = await gifs.get(input.id, settings.gifRating).catch((): never => {
      // The provider didn't answer: no GIFs for now, the same as without one.
      throw new ValidationError("GIFs aren't available right now", "message.media_off");
    });
    if (!gif) throw notFound();
    return { kind: "gif", provider: "giphy", id: gif.id, title: gif.title, width: gif.width, height: gif.height };
  }
  if (!settings.agentStickers) throw new ValidationError("Stickers are off in this workspace", "message.media_off");
  if (!UUID.test(input.agentId) || !isStickerMood(input.mood)) throw notFound();
  const [agent] = await deps.db
    .select({ id: agents.id })
    .from(agents)
    .where(
      and(eq(agents.id, input.agentId), eq(agents.orgId, orgId), isNull(agents.archivedAt), isNull(agents.deletedAt)),
    );
  if (!agent) throw notFound();
  return { kind: "sticker", agentId: agent.id, mood: input.mood };
}

/**
 * The quoted message (one statement, with its author's name): a live message of this channel and, from a thread, of
 * that thread. The main timeline stays open to the channel: it shows the agents' replies, which live in their threads.
 */
async function replyRefFor(
  db: Database,
  orgId: string,
  channelId: string,
  messageId: string,
  threadId?: string | null,
): Promise<{ ref: ReplyRef; agentRunId: string | null }> {
  const selectRef = (bounded: boolean) =>
    db
      .select({
        id: messages.id,
        channelId: messages.channelId,
        threadId: messages.threadId,
        authorType: messages.authorType,
        authorUserId: messages.authorUserId,
        authorAgentId: messages.authorAgentId,
        agentRunId: messages.agentRunId,
        body: messages.body,
        meta: messages.meta,
        deletedAt: messages.deletedAt,
        userName: schema.users.name,
        agentName: agents.name,
      })
      .from(messages)
      .leftJoin(schema.users, eq(schema.users.id, messages.authorUserId))
      .leftJoin(agents, eq(agents.id, messages.authorAgentId))
      .where(
        and(
          eq(messages.id, messageId),
          eq(messages.orgId, orgId),
          messagesCreatedAtIn(bounded ? messagePartitionBounds([messageId]) : null),
        ),
      )
      .limit(1);
  const bounds = messagePartitionBounds([messageId]);
  const [row] = await (bounds ? selectRef(true).unionAll(selectRef(false)).limit(1) : selectRef(false));
  const elsewhere = threadId && row?.id !== threadId && row?.threadId !== threadId;
  if (!row || row.deletedAt || row.channelId !== channelId || elsewhere) {
    throw new ValidationError("replyTo must be a message of this conversation", "message.reply_not_found");
  }
  const person = row.authorType === "person";
  const media = mediaOf(row.meta);
  const voice = voiceOf(row.meta);
  return {
    agentRunId: row.agentRunId,
    ref: {
      messageId: row.id,
      threadId: row.threadId,
      author: { type: row.authorType, id: authorIdOf(row) },
      authorName:
        (person ? row.userName : row.authorType === "app" ? appAuthorOf(row.meta)?.name : row.agentName) ?? "",
      // A file with no words is quoted by its name, so people and agents still see what is answered.
      excerpt: replyExcerpt(readableBody(row.body, row.meta) || fileNameOf(row.meta)),
      // A voice message with typed text is quoted by that text (`readableBody`), else named as one.
      ...(voice ? (voice.text ? {} : { mediaKind: "voice" as const }) : media ? { mediaKind: media.kind } : {}),
    },
  };
}

const fileNameOf = (meta: Record<string, unknown>) => {
  const title = (meta.artifacts as { title?: unknown }[] | undefined)?.[0]?.title;
  return typeof title === "string" ? title : "";
};

/** The ids of the files on a message (`meta.artifacts`), in order. */
export const fileIdsOf = (meta: Record<string, unknown> | undefined): string[] =>
  (Array.isArray(meta?.artifacts) ? (meta.artifacts as { id?: unknown }[]) : []).flatMap((f) =>
    typeof f?.id === "string" ? [f.id] : [],
  );

/** Files a message may carry: this workspace's, its sender's uploads or of this channel, not deleted. Throws on others. */
export async function attachmentRefsFor(db: Database, userId: string, orgId: string, channelId: string, ids: string[]) {
  const wanted = [...new Set(ids)];
  if (wanted.length > MAX_MESSAGE_ATTACHMENTS) {
    throw new ValidationError(`At most ${MAX_MESSAGE_ATTACHMENTS} files per message`, "message.too_many_attachments", {
      max: MAX_MESSAGE_ATTACHMENTS,
    });
  }
  // Fast path for freshly uploaded files already in the per-process artifact & version caches (0 SQL queries).
  if (cachesEnabled() && wanted.length > 0) {
    const cachedOut: { id: string; version: number; title: string; width?: number; height?: number }[] = [];
    for (const id of wanted) {
      const a = caches.artifacts.get(`${orgId}:${id}`) as typeof schema.artifacts.$inferSelect | null | undefined;
      if (!a || a.orgId !== orgId || a.deletedAt !== null) break;
      const allowed = a.channelId === channelId || (a.createdByType === "person" && a.createdById === userId);
      if (!allowed) break;
      const v = caches.artifactVersions.get(`${orgId}:${id}:${a.currentVersion}`) as
        | typeof schema.artifactVersions.$inferSelect
        | null
        | undefined;
      if (!v) break;
      cachedOut.push({ id: a.id, version: a.currentVersion, title: a.title, ...pictureSize(v) });
    }
    if (cachedOut.length === wanted.length) return cachedOut;
  }
  const a = schema.artifacts;
  const v = schema.artifactVersions;
  const rows = await db
    .select({ id: a.id, title: a.title, version: a.currentVersion, width: v.width, height: v.height })
    .from(a)
    .leftJoin(v, and(eq(v.artifactId, a.id), eq(v.version, a.currentVersion)))
    .where(
      and(
        eq(a.orgId, orgId),
        inArray(a.id, wanted),
        isNull(a.deletedAt),
        or(eq(a.channelId, channelId), and(eq(a.createdByType, "person"), eq(a.createdById, userId))),
      ),
    );
  if (rows.length !== wanted.length) {
    throw new ValidationError("Attach files you uploaded or files of this channel", "message.attachment_not_found");
  }
  const byId = new Map(rows.map((r) => [r.id, r]));
  return wanted.map((id) => {
    const r = byId.get(id) as (typeof rows)[number];
    // A picture's size: its card has its box before it loads.
    return { id: r.id, version: r.version, title: r.title, ...pictureSize(r) };
  });
}

const CHANNEL_LATEST_WINDOW = 100;

interface ChannelLatestPage {
  views: MessageView[];
  complete: boolean;
}

export async function getMessage(db: Executor, orgId: string, messageId: string): Promise<Message | null> {
  const load = async () => {
    const bounds = messagePartitionBounds([messageId]);
    const unpruned = () =>
      db
        .select()
        .from(messages)
        .where(and(eq(messages.id, messageId), eq(messages.orgId, orgId)))
        .limit(1);
    if (bounds) {
      // Single-statement pruned-first lookup: hits stop after 1..2 partitions (`limit 1`, fallback branch never
      // executed), while misses and pre-existing backdated rows still complete in 1 SQL statement with 0 missed rows.
      const [row] = await db
        .select()
        .from(messages)
        .where(and(eq(messages.id, messageId), eq(messages.orgId, orgId), messagesCreatedAtIn(bounds)))
        .limit(1)
        .unionAll(unpruned())
        .limit(1);
      return row ?? null;
    }
    const [row] = await unpruned();
    return row ?? null;
  };
  if ("rollback" in db) return load();
  return caches.recentMessages.getOrLoad(
    `${orgId}:${messageId}`,
    load,
    (row) => row !== null,
  ) as Promise<Message | null>;
}

/**
 * Lists messages the user may read. Without `threadId`: top-level channel
 * messages, newest page first (returned oldest → newest). With `threadId`:
 * the thread root and its replies.
 */
/** Appends a plain top-level message view into the cached latest page (when warm) instead of evicting it. */
export function appendChannelLatestView(orgId: string, channelId: string, view: MessageView): void {
  if (!cachesEnabled()) return;
  const key = `${orgId}:${channelId}`;
  const kept = caches.channelLatest.get(key) as ChannelLatestPage | undefined;
  if (!kept) return;
  const last = kept.views[kept.views.length - 1];
  if (last && last.id === view.id) return;
  const next =
    kept.views.length >= CHANNEL_LATEST_WINDOW
      ? [...kept.views.slice(kept.views.length - CHANNEL_LATEST_WINDOW + 1), view]
      : [...kept.views, view];
  caches.channelLatest.updateAndNotify(key, {
    views: next,
    complete: kept.complete && next.length < CHANNEL_LATEST_WINDOW,
  });
}

export async function listMessages(
  db: Database,
  userId: string,
  orgId: string,
  channelId: string,
  options: { threadId?: string; before?: Date; after?: Date; limit?: number; includeReplies?: boolean } = {},
): Promise<MessageView[]> {
  await requireChannelAccess(db, userId, orgId, channelId);
  const limit = Math.min(options.limit ?? 50, 200);
  if (
    cachesEnabled() &&
    !("rollback" in db) &&
    !options.threadId &&
    !options.before &&
    !options.after &&
    !options.includeReplies &&
    limit <= CHANNEL_LATEST_WINDOW
  ) {
    const key = `${orgId}:${channelId}`;
    rememberChannelLatestOrg(orgId, channelId);
    const page = (await caches.channelLatest.getOrLoad(key, async () => {
      const rows = (
        await db
          .select()
          .from(messages)
          .where(
            and(
              eq(messages.orgId, orgId),
              eq(messages.channelId, channelId),
              isNull(messages.deletedAt),
              isNull(messages.threadId),
            ),
          )
          .orderBy(desc(messages.createdAt), desc(messages.id))
          .limit(CHANNEL_LATEST_WINDOW)
      ).reverse();
      const views = await withReceipts(db, orgId, rows);
      return { views, complete: rows.length < CHANNEL_LATEST_WINDOW } satisfies ChannelLatestPage;
    })) as ChannelLatestPage;
    return page.views.length <= limit ? page.views : page.views.slice(page.views.length - limit);
  }
  const scope = and(eq(messages.orgId, orgId), eq(messages.channelId, channelId), isNull(messages.deletedAt));
  if (options.threadId) {
    const root = await getMessage(db, orgId, options.threadId);
    if (!root || root.channelId !== channelId) throw new NotFoundError("Thread not found");
    // Without moved historical messages (`meta.threadStart`), replies cannot precede the root beyond `PLACE_KEPT_MS`.
    const minReplyAt = !root.meta.threadStart ? new Date(root.createdAt.getTime() - DEFAULT_PARTITION_MARGIN_MS) : null;
    // The latest ones, as the channel's list: past the limit, a reply just said must not be the one left out.
    const replies = await db
      .select()
      .from(messages)
      .where(
        and(
          scope,
          eq(messages.threadId, options.threadId),
          minReplyAt ? gte(messages.createdAt, minReplyAt) : undefined,
          options.before ? lt(messages.createdAt, options.before) : undefined,
        ),
      )
      .orderBy(desc(messages.createdAt), desc(messages.id))
      .limit(limit);
    return withReceipts(db, orgId, [root, ...replies.reverse()]);
  }
  const top = and(scope, isNull(messages.threadId));
  let rows: Message[];
  if (options.after) {
    rows = await db
      .select()
      .from(messages)
      .where(and(top, gt(messages.createdAt, options.after)))
      .orderBy(asc(messages.createdAt), asc(messages.id))
      .limit(limit);
  } else {
    rows = (
      await db
        .select()
        .from(messages)
        .where(and(top, options.before ? lt(messages.createdAt, options.before) : undefined))
        .orderBy(desc(messages.createdAt), desc(messages.id))
        .limit(limit)
    ).reverse();
  }
  if (options.includeReplies) return listWithRepliesBatched(db, orgId, rows);
  return withReceipts(db, orgId, rows);
}

/**
 * Loads thread reply counts + up to 3 latest replies per root and enriches BOTH roots and latest replies in ONE
 * batched `withReceipts` pass (instead of calling `withReceipts` twice).
 */
async function listWithRepliesBatched(db: Database, orgId: string, roots: Message[]): Promise<MessageView[]> {
  if (roots.length === 0) return [];
  const ids = roots.map((r) => r.id);
  const idArray = `{${ids.join(",")}}`;
  // Without range-moved threads (`meta.threadStart`), replies post after their root (within `PLACE_KEPT_MS`),
  // allowing PostgreSQL to prune monthly partitions older than the oldest root on the page.
  const hasMovedThread = roots.some((r) => Boolean(r.meta.threadStart));
  const minReplyAt = hasMovedThread
    ? null
    : new Date(Math.min(...roots.map((r) => r.createdAt.getTime())) - DEFAULT_PARTITION_MARGIN_MS);
  const [counts, recent] = await Promise.all([
    db
      .select({
        threadId: messages.threadId,
        n: sql<number>`count(*)::int`,
        last: sql<string>`max(${messages.createdAt})`,
      })
      .from(messages)
      .where(
        and(
          eq(messages.orgId, orgId),
          sql`${messages.threadId} = any(${idArray}::uuid[])`,
          minReplyAt ? gte(messages.createdAt, minReplyAt) : undefined,
          isNull(messages.deletedAt),
          // An agent's sticker or GIF after its own reply (ADR 0091) is part of that reply: not one more.
          sql`${messages.meta}->>'mediaAfter' is null`,
          sql`not ${silentAutoWorkSql(sql`${messages.meta}`)}`,
          sql`not ${quietNoticeSql(sql`${messages.meta}`)}`,
        ),
      )
      .groupBy(messages.threadId),
    db
      .select()
      .from(messages)
      .where(
        and(
          eq(messages.orgId, orgId),
          sql`${messages.threadId} = any(${idArray}::uuid[])`,
          minReplyAt ? gte(messages.createdAt, minReplyAt) : undefined,
          isNull(messages.deletedAt),
          sql`not ${quietNoticeSql(sql`${messages.meta}`)}`,
          sql`not ${silentAutoWorkSql(sql`${messages.meta}`)}`,
        ),
      )
      .orderBy(desc(messages.createdAt), desc(messages.id))
      .limit(Math.min(600, ids.length * 20)),
  ]);
  const latestByThread = new Map<string, Message[]>();
  const allReplies: Message[] = [];
  for (const m of recent) {
    const key = m.threadId ?? "";
    let list = latestByThread.get(key);
    if (!list) {
      list = [];
      latestByThread.set(key, list);
    }
    if (list.length < 3) {
      list.push(m);
      allReplies.push(m);
    }
  }
  const combinedViews = await withReceipts(db, orgId, allReplies.length > 0 ? [...roots, ...allReplies] : roots);
  const rootViews = combinedViews.slice(0, roots.length);
  const replyViewById = new Map<string, MessageView>();
  for (let i = roots.length; i < combinedViews.length; i++) {
    const v = combinedViews[i];
    if (v) replyViewById.set(v.id, v);
  }
  const countBy = new Map(counts.map((c) => [c.threadId ?? "", c]));
  return rootViews.map((r) => {
    const c = countBy.get(r.id);
    const latest = (latestByThread.get(r.id) ?? [])
      .reverse()
      .flatMap((m) => (replyViewById.has(m.id) ? [replyViewById.get(m.id) as MessageView] : []));
    return {
      ...r,
      replies: { count: c?.n ?? 0, lastAt: c?.last ? new Date(c.last).toISOString() : null, latest },
    };
  });
}

/** Which of these messages are pinned (cached per channel via `caches.channelPins`, invalidated on pin/unpin). */
async function pinnedOf(db: Database, orgId: string, list: Message[]): Promise<Set<string>> {
  if (list.length === 0) return new Set();
  const channelIds = [...new Set(list.map((m) => m.channelId))];
  if (cachesEnabled()) {
    const sets = await Promise.all(
      channelIds.map((channelId) =>
        caches.channelPins.getOrLoad(`${orgId}:${channelId}`, async () => {
          const rows = await db
            .select({ messageId: schema.messagePins.messageId })
            .from(schema.messagePins)
            .where(and(eq(schema.messagePins.orgId, orgId), eq(schema.messagePins.channelId, channelId)));
          return new Set(rows.map((r) => r.messageId));
        }),
      ),
    );
    if (sets.length === 1) return sets[0] as Set<string>;
    const merged = new Set<string>();
    for (const s of sets) for (const id of s) merged.add(id);
    return merged;
  }
  const p = schema.messagePins;
  const rows = await db
    .select({ messageId: p.messageId })
    .from(p)
    .where(
      and(
        eq(p.orgId, orgId),
        sql`${p.channelId} = any(${`{${channelIds.join(",")}}`}::uuid[])`,
        sql`${p.messageId} = any(${`{${list.map((m) => m.id).join(",")}}`}::uuid[])`,
      ),
    );
  return new Set(rows.map((r) => r.messageId));
}

interface ReceiptRun {
  id: string;
  triggerMessageId: string;
  agentId: string;
  status: Receipts["handled"][number]["status"];
  error: string | null;
  outage: boolean;
  quota: { until?: string } | null;
  computer: "queued" | "away" | "line" | null;
  usage: "plan" | "budget" | null;
  passed: boolean;
}
interface ReceiptRows {
  decisions: {
    messageId: string;
    candidates: { agentId: string; score: number }[];
    error: string | null;
    strategy: string;
    selected: string[];
  }[];
  runs: ReceiptRun[];
  steeredRuns: ReceiptRun[];
  answeredRuns: (ReceiptRun & { questionId: string })[];
}

interface MessageExtrasPayload extends ReceiptRows {
  usage: { runId: string; model: string; input: number; output: number }[];
  reactions: { messageId: string; reaction: string; userId: string | null; agentId: string | null }[];
  memories: {
    id: string;
    agentId: string;
    kind: string;
    content: string;
    sourceIds: string[];
    channelIds: string[];
    createdAt: string;
  }[];
  actions: (typeof schema.agentActions.$inferSelect & {
    createdAt: string;
    undoableUntil: string;
    undoneAt: string | null;
    redoneAt: string | null;
  })[];
}

/**
 * Loads all per-page message enrichments (routing decisions, runs, steered/answered runs, usage, reactions,
 * memories, and agent actions) in ONE fixed-arity prepared SQL statement instead of 6–8 separate variable-arity queries.
 */
async function loadMessageExtras(
  db: Database,
  orgId: string,
  allIds: string[],
  receiptIds: string[],
  steeredIds: string[],
  questionIds: string[],
  runIds: string[],
  personIds: string[],
  agentMessageIds: string[],
): Promise<MessageExtrasPayload> {
  const arr = (ids: string[]) => `{${ids.join(",")}}`;
  const runFields = sql`
    'id', agent_runs.id,
    'triggerMessageId', agent_runs.trigger_message_id,
    'agentId', agent_runs.agent_id,
    'status', agent_runs.status,
    'error', agent_runs.error,
    'outage', ${outageParkedSql},
    'quota', ${outageQuotaSql},
    'computer', ${computerWaitSql},
    'usage', ${usageWaitSql},
    'passed', ${passedSql}`;
  const [row] = rowsOf<{ extras: MessageExtrasPayload }>(
    await db.execute(sql`select json_build_object(
      'decisions', case when cardinality(${arr(receiptIds)}::uuid[]) > 0 then coalesce((
        select json_agg(json_build_object(
          'messageId', d.message_id,
          'candidates', d.candidates,
          'error', d.error,
          'strategy', d.strategy,
          'selected', d.selected_agent_ids
        ))
        from ${schema.routingDecisions} d
        where d.org_id = ${orgId}::uuid and d.message_id = any(${arr(receiptIds)}::uuid[])
      ), '[]'::json) else '[]'::json end,
      'runs', case when cardinality(${arr(receiptIds)}::uuid[]) > 0 then coalesce((
        select json_agg(json_build_object(
          ${runFields}
        ))
        from ${schema.agentRuns} agent_runs
        where agent_runs.org_id = ${orgId}::uuid and agent_runs.trigger_message_id = any(${arr(receiptIds)}::uuid[])
      ), '[]'::json) else '[]'::json end,
      'steeredRuns', case when cardinality(${arr(steeredIds)}::uuid[]) > 0 then coalesce((
        select json_agg(json_build_object(
          ${runFields}
        ))
        from ${schema.agentRuns} agent_runs
        where agent_runs.org_id = ${orgId}::uuid and agent_runs.id = any(${arr(steeredIds)}::uuid[])
      ), '[]'::json) else '[]'::json end,
      'answeredRuns', case when cardinality(${arr(questionIds)}::uuid[]) > 0 then coalesce((
        select json_agg(json_build_object(
          'questionId', q.id,
          ${runFields}
        ))
        from ${agentQuestions} q
        inner join ${schema.agentRuns} agent_runs on agent_runs.id = q.run_id
        where q.org_id = ${orgId}::uuid and agent_runs.org_id = q.org_id and q.id = any(${arr(questionIds)}::uuid[])
      ), '[]'::json) else '[]'::json end,
      'usage', case when cardinality(${arr(runIds)}::uuid[]) > 0 then coalesce((
        select json_agg(json_build_object(
          'runId', u.run_id,
          'model', u.model,
          'input', u.input,
          'output', u.output
        ))
        from (
          select u.run_id,
            max(u.model) as model,
            coalesce(sum(u.input_tokens + u.cache_read_tokens + u.cache_write_tokens), 0)::int as input,
            coalesce(sum(u.output_tokens), 0)::int as output
          from ${schema.usageRecords} u
          where u.org_id = ${orgId}::uuid
            and u.run_id = any(${arr(runIds)}::uuid[])
            and u.kind = 'agent'
            and u.provider <> ${WEB_USAGE_PROVIDER}
          group by u.run_id
        ) u
      ), '[]'::json) else '[]'::json end,
      'reactions', case when cardinality(${arr(allIds)}::uuid[]) > 0 then coalesce((
        select json_agg(json_build_object(
          'messageId', r.message_id,
          'reaction', r.reaction,
          'userId', r.user_id,
          'agentId', r.agent_id
        ) order by r.created_at asc)
        from ${schema.messageReactions} r
        where r.org_id = ${orgId}::uuid and r.message_id = any(${arr(allIds)}::uuid[])
      ), '[]'::json) else '[]'::json end,
      'memories', case when cardinality(${arr(personIds)}::uuid[]) > 0 then coalesce((
        select json_agg(json_build_object(
          'id', ci.id,
          'agentId', ci.agent_id,
          'kind', ci.kind,
          'content', ci.content,
          'sourceIds', ci.source_ids,
          'channelIds', ci.channel_ids,
          'createdAt', ci.created_at
        ) order by ci.created_at asc)
        from ${schema.contextItems} ci
        where ci.org_id = ${orgId}::uuid
          and ci.status = 'active'
          and ci.agent_id is not null
          and ci.superseded_by is null
          and ci.created_by_kind <> 'agent'
          and ci.kind in ('fact', 'preference', 'decision', 'note', 'lesson')
          and cardinality(ci.source_ids) > 0
          and ci.source_ids && ${arr(personIds)}::uuid[]
      ), '[]'::json) else '[]'::json end,
      'actions', case when cardinality(${arr(agentMessageIds)}::uuid[]) > 0 then coalesce((
        select json_agg(json_build_object(
          'id', aa.id,
          'orgId', aa.org_id,
          'runId', aa.run_id,
          'agentId', aa.agent_id,
          'messageId', aa.message_id,
          'requestedByUserId', aa.requested_by_user_id,
          'kind', aa.kind,
          'targetType', aa.target_type,
          'targetId', aa.target_id,
          'target', aa.target,
          'params', aa.params,
          'createdAt', aa.created_at,
          'undoableUntil', aa.undoable_until,
          'undoneAt', aa.undone_at,
          'undoneByUserId', aa.undone_by_user_id,
          'redoneAt', aa.redone_at
        ) order by aa.created_at asc, aa.id asc)
        from ${schema.agentActions} aa
        where aa.org_id = ${orgId}::uuid and aa.message_id = any(${arr(agentMessageIds)}::uuid[])
      ), '[]'::json) else '[]'::json end
    ) as extras`),
  );
  return (
    row?.extras ?? {
      decisions: [],
      runs: [],
      steeredRuns: [],
      answeredRuns: [],
      usage: [],
      reactions: [],
      memories: [],
      actions: [],
    }
  );
}

const longWorkOf = (m: Message, works: Map<string, WorkView>) => {
  const id = (m.meta.longWork as { id?: unknown } | undefined)?.id;
  const view = typeof id === "string" ? works.get(id) : undefined;
  return view ? { longWork: view } : {};
};

/** Message views with what lists carry: receipts, usage, reactions, memory marks, pins, wiki links. */
export const withMessageDetails = (db: Database, orgId: string, list: Message[]) => withReceipts(db, orgId, list);

/** Messages as the apps read them (receipts and the rest), for a list read elsewhere (a session's view). */
export async function withReceipts(db: Database, orgId: string, list: Message[]): Promise<MessageView[]> {
  if (list.length === 0) return [];
  const allIds: string[] = [];
  const receiptMessages: Message[] = [];
  const receiptIds: string[] = [];
  const steeredSet = new Set<string>();
  const questionSet = new Set<string>();
  const runIdSet = new Set<string>();
  const personById = new Map<string, Message>();
  const agentMessageIds: string[] = [];
  const workIds: string[] = [];

  for (const m of list) {
    allIds.push(m.id);
    if (m.authorType === "person" || m.authorType === "app" || m.mentionedAgentIds.length > 0) {
      receiptMessages.push(m);
      receiptIds.push(m.id);
      for (const id of steeredOf(m)) steeredSet.add(id);
      const q = questionOf(m);
      if (q) questionSet.add(q);
    }
    if (m.authorType === "agent") {
      agentMessageIds.push(m.id);
      if (m.agentRunId) runIdSet.add(m.agentRunId);
    } else if (m.authorType === "person") {
      personById.set(m.id, m);
    }
    const workId = (m.meta.longWork as { id?: unknown } | undefined)?.id;
    if (typeof workId === "string") workIds.push(workId);
  }

  const [extras, pinned, works] = await Promise.all([
    loadMessageExtras(
      db,
      orgId,
      allIds,
      receiptIds,
      [...steeredSet],
      [...questionSet],
      [...runIdSet],
      [...personById.keys()],
      agentMessageIds,
    ),
    pinnedOf(db, orgId, list),
    workIds.length ? workViews(db, orgId, workIds) : Promise.resolve(new Map<string, WorkView>()),
  ]);

  const receipts = messageReceipts(receiptMessages, extras);

  const usage = new Map<string, MessageUsage>();
  for (const r of extras.usage) {
    if (!r.runId) continue;
    usage.set(r.runId, { model: r.model, inputTokens: Number(r.input), outputTokens: Number(r.output) });
  }

  const reactions = new Map<string, ReactionCount[]>();
  if (extras.reactions.length > 0) {
    const byMessage = new Map<string, typeof extras.reactions>();
    for (const r of extras.reactions) {
      const bucket = byMessage.get(r.messageId);
      if (bucket) bucket.push(r);
      else byMessage.set(r.messageId, [r]);
    }
    for (const [id, rows] of byMessage) reactions.set(id, groupReactions(rows));
  }

  const memories = new Map<string, MessageMemory[]>();
  for (const row of extras.memories) {
    const iso = new Date(row.createdAt).toISOString();
    for (const sourceId of row.sourceIds ?? []) {
      const m = personById.get(sourceId);
      if (!m || !row.agentId || !(row.channelIds ?? []).every((c) => c === m.channelId)) continue;
      const view: MessageMemory = {
        id: row.id,
        agentId: row.agentId,
        kind: row.kind as MessageMemory["kind"],
        text: row.content,
        createdAt: iso,
      };
      const existing = memories.get(m.id);
      if (existing) existing.push(view);
      else memories.set(m.id, [view]);
    }
  }

  const actions = new Map<string, AgentActionView[]>();
  for (const r of extras.actions) {
    if (!r.messageId) continue;
    const view = actionView({
      ...r,
      before: null,
      after: null,
      createdAt: new Date(r.createdAt),
      undoableUntil: new Date(r.undoableUntil),
      undoneAt: r.undoneAt ? new Date(r.undoneAt) : null,
      redoneAt: r.redoneAt ? new Date(r.redoneAt) : null,
    });
    const bucket = actions.get(r.messageId);
    if (bucket) bucket.push(view);
    else actions.set(r.messageId, [view]);
  }

  const views = list.map((m) => {
    const runUsage = m.agentRunId ? usage.get(m.agentRunId) : undefined;
    const reacted = reactions.get(m.id);
    return {
      ...messageView(m),
      ...(receipts.has(m.id) ? { receipts: receipts.get(m.id) } : {}),
      ...(runUsage ? { usage: runUsage } : {}),
      ...(reacted ? { reactions: reacted } : {}),
      ...(memories.has(m.id) ? { memories: memories.get(m.id) } : {}),
      ...(pinned.has(m.id) ? { pinned: true } : {}),
      ...(actions.has(m.id) ? { actions: actions.get(m.id) } : {}),
      ...longWorkOf(m, works),
    };
  });

  // Run independent post-enrichments in parallel when applicable (each short-circuits with 0 SQL when not needed).
  const hasWiki = views.some((v) => v.body.includes("[["));
  const hasArtifacts = views.some((v) => fileIdsOf(v.meta).length > 0);
  const hasQuotes = views.some((v) => Boolean((v.meta.replyTo as ReplyRef | undefined)?.messageId));
  if (!hasWiki && !hasArtifacts && !hasQuotes) return views;
  if ([hasWiki, hasArtifacts, hasQuotes].filter(Boolean).length === 1) {
    if (hasWiki) return withWikiLinks(db, orgId, views);
    if (hasArtifacts) return withDeletedArtifacts(db, orgId, views);
    return withGoneQuotes(db, orgId, views);
  }
  const [wikiViews, artifactViews, quoteViews] = await Promise.all([
    hasWiki ? withWikiLinks(db, orgId, views) : Promise.resolve(views),
    hasArtifacts ? withDeletedArtifacts(db, orgId, views) : Promise.resolve(views),
    hasQuotes ? withGoneQuotes(db, orgId, views) : Promise.resolve(views),
  ]);
  return views.map((v, i) => {
    const w = wikiViews[i];
    const a = artifactViews[i];
    const q = quoteViews[i];
    let meta = v.meta;
    if (w && w.meta !== v.meta) meta = { ...meta, wikiLinks: w.meta.wikiLinks };
    if (a && a.meta !== v.meta) meta = { ...meta, artifacts: a.meta.artifacts };
    if (q && q.meta !== v.meta) meta = { ...meta, replyTo: q.meta.replyTo };
    return meta === v.meta ? v : { ...v, meta };
  });
}

/** A quote of a message deleted since keeps only that: the words saved with it go when the original does. */
async function withGoneQuotes(db: Database, orgId: string, views: MessageView[]): Promise<MessageView[]> {
  const quoteOf = (v: MessageView) => v.meta.replyTo as ReplyRef | undefined;
  const ids = [...new Set(views.flatMap((v) => quoteOf(v)?.messageId ?? []))];
  if (ids.length === 0) return views;
  const load = (targetIds: string[], bounded: boolean) =>
    db
      .select({ id: messages.id, deletedAt: messages.deletedAt })
      .from(messages)
      .where(
        and(
          eq(messages.orgId, orgId),
          inArray(messages.id, targetIds),
          messagesCreatedAtIn(bounded ? messagePartitionBounds(targetIds) : null),
        ),
      );
  const bounds = messagePartitionBounds(ids);
  const rows = await load(ids, bounds !== null);
  if (bounds !== null && rows.length < ids.length) {
    const seen = new Set(rows.map((r) => r.id));
    const missing = ids.filter((id) => !seen.has(id));
    if (missing.length > 0) rows.push(...(await load(missing, false)));
  }
  const alive = new Set(rows.filter((m) => m.deletedAt === null).map((m) => m.id));
  return views.map((v) => {
    const quote = quoteOf(v);
    if (!quote || alive.has(quote.messageId)) return v;
    const { mediaKind: _gone, ...kept } = quote;
    return { ...v, meta: { ...v.meta, replyTo: { ...kept, authorName: "", excerpt: "", deleted: true } } };
  });
}
