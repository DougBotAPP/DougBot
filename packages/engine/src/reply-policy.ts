import { and, asc, type Executor, eq, gte, isNull, ne, rowsOf, schema, sql } from "@dougbot/db";
import { memoizedRunRead } from "./cache";
import { cutText } from "./format";
import { messagePosition, messagePositionOf } from "./message-place";
import type { Message } from "./messages";
import type { AgentRun } from "./runs";
import type { ToolDefinition, ToolSource } from "./tools/types";

const { agentRuns, messages, agents, routingDecisions } = schema;

/**
 * Who may stay quiet, and the silence word that is never posted.
 *
 * There is no magic word: a run nobody called by name may `pass` (a tool), and
 * a final text that is only the old sentinel (`NO_REPLY` and its variants) is
 * never posted on any run. A run that was addressed directly and answers only
 * the sentinel is told once to answer the person (`ANSWER_NUDGE`).
 */

/** The word models use for "nothing to say" (routines asked for it; models still write it elsewhere). */
export const NO_REPLY = "NO_REPLY";

/** Name of the built-in tool a run not called by name ends with when it has nothing to add. */
export const PASS_TOOL = "pass";

/** What a run that must answer reads after a reply that was only the sentinel (or nothing). */
export const ANSWER_NUDGE = "You were addressed directly; answer the person.";

/** The prompt block of runs that may pass. */
export const WHY_YOU_WERE_CALLED =
  '# Why you were called\nNobody called you by name; you were brought in because you might have something to add. If you don\'t, or another agent already answered, call pass: staying quiet in a room is normal. A thanks, an ok or people talking among themselves asks nothing of you: pass at once, without looking anything up and without re-checking an answer already given. Speak only when the message asks something in your area that nobody has answered yet. A greeting, or someone asking whether anyone is there because nobody answered ("alô???"), gets one short friendly line back, nothing more.';

/** The prompt block of a run another agent's @mention woke (`byAnotherAgent`): it may pass too. */
export const WHY_AN_AGENT_CALLED =
  "# Why you were called\nAnother agent mentioned you, not a person. Do only what its message asks of you: work, a question, or something to act on. If it only names you, credits or cites you, thanks you, agrees or signs off, call pass at once, without looking anything up: nothing is posted, and a thanks never needs one back. The person's question is that agent's to answer: never answer it again, restate its answer, confirm it or nitpick it here. If its answer is wrong in a way that matters, tell that agent privately with tell_agent and pass.";

/**
 * Another agent's message that @mentions it woke the run (`dispatchMentions`), not one of its own lines (a notice, a
 * task's end, a follow-up): an agent's mention wakes when the judge reads a request to it (ADR 0089), so the run may
 * still find nothing for it. Hop 2 or more: a person's click on that message (Continuar on a pause card, "Responder
 * agora") starts the run at hop 1 in a fresh stretch, and then it answers.
 */
export const byAnotherAgent = (
  run: Pick<AgentRun, "agentId" | "trigger" | "hop">,
  trigger: (Pick<Message, "authorType"> & { authorAgentId?: string | null }) | null | undefined,
) =>
  run.trigger === "mention" &&
  run.hop >= 2 &&
  trigger?.authorType === "agent" &&
  !!trigger.authorAgentId &&
  trigger.authorAgentId !== run.agentId;

/** The prompt block of a run only a person's mention of everyone woke (`byEveryone`): it may pass too. */
export const WHY_EVERYONE_CALLED =
  "# Why you were called\nA person mentioned everyone in this conversation (@everyone), not you by name. Answer only if the message asks something of you or in your area that nobody has answered yet; an announcement, a greeting to all or something for the people here asks nothing of you: call pass at once.";

/** A mention of everyone woke the run (`meta.everyoneAgentIds`, written with the message), its name not. */
export const byEveryone = (
  run: Pick<AgentRun, "agentId" | "trigger">,
  trigger: Pick<Message, "meta"> | null | undefined,
) => {
  const ids = trigger?.meta?.everyoneAgentIds;
  return (
    run.trigger === "mention" && Array.isArray(ids) && ids.includes(run.agentId) && !answersForEveryone(run, trigger)
  );
};

/**
 * The one agent a person's mention of everyone was judged to need (`classifyEveryone`, `everyoneShape.by`): it owes
 * the answer, for all the agents here.
 */
export const answersForEveryone = (
  run: Pick<AgentRun, "agentId" | "trigger">,
  trigger: Pick<Message, "meta"> | null | undefined,
) => {
  const shape = trigger?.meta?.everyoneShape as { answer?: unknown; by?: unknown } | undefined;
  return run.trigger === "mention" && shape?.answer === "one" && shape.by === run.agentId;
};

/** The prompt block of the run that answers a mention of everyone for all the agents (`answersForEveryone`). */
export const WHY_ANSWER_FOR_EVERYONE =
  '# Why you were called\nA person mentioned everyone in this conversation (@everyone). One answer serves all of you, so you answer for all the agents here: the others read it and stay quiet. Answer once, for the team. A rule or anything to keep from it is the whole team\'s: save it once with `remember` and for: "team", and never ask the other agents to save copies.';

export interface ReplyPolicy {
  /** Nobody called it by name: it may end without a message (`pass`, an empty or sentinel-only answer). */
  mayPass: boolean;
  /** Background work (`agent_runs.background`): its final answer is never posted (`closeRoutineRun`). */
  background: boolean;
}

/**
 * Notices that only inform the agent (ADR 0053 §10): another agent's note, the late result of a wait it
 * stopped waiting on, its own fast reply, its own follow-up coming due, what happened on GitHub (it answers there),
 * the asks its ended background work took on (the work may have done them). The run one of them wakes may stay quiet.
 */
const INFORMING_NOTICES: ReadonlySet<string> = new Set([
  "agent_note",
  "wait_result",
  "talker_reply",
  "follow_up",
  "github_event",
  "work_follow_up",
  "agent_interrupted",
]);

/**
 * How a run must answer. Only runs nobody called by name may pass: the router
 * brought them in (a person's message without a mention, or an agent's reply
 * it chimes in on, `meta.joined`), another agent's @mention woke them
 * (`byAnotherAgent`), a person's mention of everyone woke them (`byEveryone`), or a notice that only informs woke them
 * (`INFORMING_NOTICES`). Never a person's mention, a DM, another agent's
 * `ask_agent` consultation (a DM between agents), a routine's
 * call or report, a quote reply to this agent, a router follow-up to the agent
 * the person was talking to, nor a run a person answered or wrote into
 * (`answerOwed`). A run catching up after a usage pause (`catchUp`) may pass whoever called it: what it was asked
 * may have been answered or dropped while it waited. So may one whose own request was withdrawn as moot (`moot`): what
 * met its need may have met the person's too.
 */
export function replyPolicyFor(
  run: Pick<AgentRun, "agentId" | "trigger" | "background" | "hop">,
  trigger: (Pick<Message, "authorType" | "meta"> & { authorAgentId?: string | null }) | null | undefined,
  options: { followUp?: boolean; answerOwed?: boolean; catchUp?: boolean; moot?: boolean } = {},
): ReplyPolicy {
  if (run.background) return { mayPass: false, background: true };
  if (options.answerOwed) return { mayPass: false, background: false };
  // Catching up after a usage pause (`catch-up.ts`): someone else may have answered it meanwhile.
  if (options.catchUp || options.moot) return { mayPass: true, background: false };
  // A WhatsApp group's autopilot heard a message nobody addressed to it, or watches every message: it stays quiet when
  // it has nothing to add (docs/adr/doug-0161-whatsapp-group-autopilot.md). Only the server writes that meta.
  const group = trigger?.meta?.whatsappGroup as { mayPass?: unknown } | undefined;
  if (group?.mayPass === true) return { mayPass: true, background: false };
  const notice = trigger?.meta?.notice as
    | { kind?: unknown; refs?: { report?: unknown; issueId?: unknown } }
    | undefined;
  // Someone in an external call asked aloud and is waiting to hear the answer.
  if (notice?.kind === "meeting_request") return { mayPass: false, background: false };
  if (typeof notice?.kind === "string" && INFORMING_NOTICES.has(notice.kind))
    return { mayPass: true, background: false };
  // What the server found watching Gestão de projetos is handled out of sight: the person hears only what needs them.
  // The start of a task's work (`refs.issueId`) is work like any other, answered in the task's conversation.
  if (notice?.kind === "portal_watch" && !notice.refs?.issueId) return { mayPass: true, background: false };
  // A routine that speaks only when there is news (ADR 0053 §7): the run its report woke may find nothing new
  // for the people (only what it already told them) and stay quiet. One that reports every time always posts.
  if (notice?.kind === "routine_handoff" && notice.refs?.report !== "always")
    return { mayPass: true, background: false };
  // The end of a task a routine started follows the same report policy (`wakeConversationForTask`).
  const task = trigger?.meta?.machineTask as { routine?: { report?: unknown } } | undefined;
  if (task?.routine && task.routine.report !== "always") return { mayPass: true, background: false };
  if (byAnotherAgent(run, trigger) || byEveryone(run, trigger)) return { mayPass: true, background: false };
  if (run.trigger !== "router" || options.followUp) return { mayPass: false, background: false };
  const meta = trigger?.meta ?? {};
  // A routine's call is a person's message written for its creator; an agent's message about a routine's
  // report carries the tag too (§7), and another agent the router brings in may still pass on it.
  if (meta.routine && trigger?.authorType === "person") return { mayPass: false, background: false };
  const replyTo = meta.replyTo as { author?: { type?: unknown; id?: unknown } } | undefined;
  const quotesThisAgent = replyTo?.author?.type === "agent" && replyTo.author.id === run.agentId;
  return { mayPass: !quotesThisAgent, background: false };
}

/**
 * The router's decision for the trigger kept the person with the agent they were talking to: that agent was
 * addressed. Only code starts `routing_decisions.reason` with the marker (router.ts `FOLLOW_UP`): a step's own
 * words come after its name, so a model can't take an agent's right to stay quiet.
 */
const followUpSql = sql<boolean>`exists (select 1 from ${routingDecisions} d
  where d.message_id = ${agentRuns.triggerMessageId} and d.reason like 'follow-up%')`;

/**
 * `replyPolicyFor` from the database (the run, its trigger, the router's decision): one read. `listsPass`:
 * `pass` is in its tools, also once it may no longer pass (`Transcript.passListed`). A moot request lets it pass but
 * never adds `pass` to a run that started without it: its replayed thinking needs the same tools.
 */
export async function loadReplyPolicy(
  db: Executor,
  orgId: string,
  runId: string,
): Promise<(ReplyPolicy & { listsPass: boolean }) | null> {
  if (!runId) return null;
  const load = async (): Promise<(ReplyPolicy & { listsPass: boolean }) | null> => {
    // Detoast `agent_runs.transcript` once via LATERAL `jsonb_to_record`, and prune `messages` partitions via the
    // UUIDv7 trigger id timestamp (±1 day) while keeping a full fallback for non-v7 ids.
    const [row] = rowsOf<{
      agent_id: string;
      hop: number;
      trigger: AgentRun["trigger"];
      background: boolean;
      answer_owed: boolean;
      pass_listed: boolean;
      catch_up: boolean;
      moot: boolean;
      author_type: Message["authorType"] | null;
      author_agent_id: string | null;
      meta: Record<string, unknown> | string | null;
      follow_up: boolean;
    }>(
      await db.execute(sql`
        select
          r.agent_id,
          r.hop,
          r.trigger,
          r.background,
          coalesce(t."answerOwed", false) as answer_owed,
          coalesce(t."passListed", false) as pass_listed,
          coalesce((t."catchUp" ->> 'mayPass')::boolean, false) as catch_up,
          coalesce(t."requestMoot", false) as moot,
          m.author_type,
          m.author_agent_id,
          m.meta,
          (r.trigger = 'router' and exists (
            select 1 from ${routingDecisions} d
            where d.message_id = r.trigger_message_id and d.reason like 'follow-up%'
          )) as follow_up
        from ${agentRuns} r
        left join lateral jsonb_to_record(r.transcript) as t(
          "answerOwed" boolean,
          "passListed" boolean,
          "catchUp" jsonb,
          "requestMoot" boolean
        ) on true
        left join ${messages} m
          on m.org_id = r.org_id
          and m.id = r.trigger_message_id
          and m.created_at >= case
            when substring(r.trigger_message_id::text, 15, 1) = '7'
              then to_timestamp((('x' || translate(substring(r.trigger_message_id::text, 1, 13), '-', ''))::bit(48)::bigint) / 1000.0) - interval '1 day'
            else '-infinity'::timestamptz
          end
          and m.created_at <= case
            when substring(r.trigger_message_id::text, 15, 1) = '7'
              then to_timestamp((('x' || translate(substring(r.trigger_message_id::text, 1, 13), '-', ''))::bit(48)::bigint) / 1000.0) + interval '1 day'
            else 'infinity'::timestamptz
          end
        where r.id = ${runId}::uuid and r.org_id = ${orgId}::uuid
      `),
    );
    if (!row) return null;
    const run = {
      agentId: row.agent_id,
      hop: Number(row.hop),
      trigger: row.trigger,
      background: row.background === true,
    };
    const meta =
      typeof row.meta === "string"
        ? (JSON.parse(row.meta) as Record<string, unknown>)
        : (row.meta ?? ({} as Record<string, unknown>));
    const trigger = row.author_type ? { authorType: row.author_type, authorAgentId: row.author_agent_id, meta } : null;
    const options = {
      followUp: row.follow_up === true,
      answerOwed: row.answer_owed === true,
      catchUp: row.catch_up === true,
    };
    const policy = replyPolicyFor(run, trigger, { ...options, moot: row.moot === true });
    return { ...policy, listsPass: replyPolicyFor(run, trigger, options).mayPass || row.pass_listed === true };
  };
  if ("rollback" in db) return load();
  return memoizedRunRead(`replyPolicy:${orgId}:${runId}`, load);
}

/** Whether the router sent this run's trigger to it as a follow-up of its own conversation. */
export async function routedAsFollowUp(db: Executor, run: Pick<AgentRun, "id" | "trigger">): Promise<boolean> {
  if (run.trigger !== "router") return false;
  const [row] = await db.select({ followUp: followUpSql }).from(agentRuns).where(eq(agentRuns.id, run.id));
  return row?.followUp === true;
}

// ── The sentinel ─────────────────────────────────────────────────────────────

/** Marks and punctuation a model wraps the word in: `NO_REPLY`, **NO_REPLY**, "NO_REPLY.", [NO_REPLY]. */
const WS_CHAR = /\s/;
const ASCII_WS = new Set(" \t\n\r\f\v");
const isWsChar = (ch: string) => ASCII_WS.has(ch) || (ch.charCodeAt(0) >= 0xa0 && WS_CHAR.test(ch));
const EDGE_CHARS = new Set(" \t\n\r\f\v`*_~\"'“”‘’()[]{}<>.,!?:;#|-");
const isEdgeChar = (ch: string) => EDGE_CHARS.has(ch) || (ch.charCodeAt(0) >= 0xa0 && WS_CHAR.test(ch));
const OPEN_EDGE_CHARS = new Set(" \t\n\r\f\v`*_~\"'“”‘’()[]{}<>#|-");
const isOpenEdgeChar = (ch: string) => OPEN_EDGE_CHARS.has(ch) || (ch.charCodeAt(0) >= 0xa0 && WS_CHAR.test(ch));
const MARKS_SET = new Set("`*_~\"'“”‘’()[]<>");
const GLUED_START_TAIL = new Set(".!:;,-");
/** The word alone, in any case and spelling the models use (not "No reply.", which is a real answer). */
const WORD = /^no[_-]?reply$/i;
/** Fast substring check before splitting ordinary multi-line replies that cannot contain any sentinel variant. */
const SENTINEL_HINT = /no[_ -]?reply/i;
const SPELLINGS = ["no_reply", "no-reply", "noreply"];

/** Linear two-pointer trim of wrapping marks/punctuation/whitespace without O(N²) alternation regexes. */
function edgeBounds(s: string): [number, number] {
  let start = 0;
  let end = s.length;
  while (start < end && isEdgeChar(s.charAt(start))) start++;
  while (end > start && isEdgeChar(s.charAt(end - 1))) end--;
  return [start, end];
}

/** A line that is only the word (with marks, spacing, punctuation). */
export const isSentinelLine = (line: string) => {
  const [start, end] = edgeBounds(line);
  const len = end - start;
  if (len < 7 || len > 8) return false;
  const c = line.slice(start, end);
  return WORD.test(c) || c === "NO REPLY";
};

/** The whole text is the word cut short ("NO", "NO_RE"): a model stopped mid-word. */
const isTruncatedSentinel = (text: string) => {
  const [start, end] = edgeBounds(text);
  const len = end - start;
  return len >= 2 && len <= NO_REPLY.length && NO_REPLY.startsWith(text.slice(start, end));
};

/** A line being streamed that may still turn into the word on its own. */
function couldBeSentinelLine(open: string) {
  if (isSentinelLine(open)) return true;
  let start = 0;
  while (start < open.length && isOpenEdgeChar(open.charAt(start))) start++;
  if (start === open.length) return true;
  if (open.length - start > NO_REPLY.length) return false;
  const r = open.slice(start);
  return SPELLINGS.some((s) => s.startsWith(r.toLowerCase())) || "NO REPLY".startsWith(r);
}

/**
 * The exact word glued to real text at the start of a line ("NO_REPLY Sure…"); not part of an identifier.
 * Linear equivalent of `/^(\s*)[MARKS]*NO_REPLY(?!_[A-Za-z0-9]|[0-9])[MARKS.!:;,-]*\s* /`.
 */
function stripGluedStart(line: string): string {
  let wsEnd = 0;
  while (wsEnd < line.length && isWsChar(line.charAt(wsEnd))) wsEnd++;
  let i = wsEnd;
  while (i < line.length && MARKS_SET.has(line.charAt(i))) i++;
  if (!line.startsWith(NO_REPLY, i)) return line;
  let j = i + NO_REPLY.length;
  const next = line[j];
  if (next !== undefined) {
    if (next >= "0" && next <= "9") return line;
    if (next === "_" && j + 1 < line.length) {
      const after = line.charAt(j + 1);
      if ((after >= "A" && after <= "Z") || (after >= "a" && after <= "z") || (after >= "0" && after <= "9")) {
        return line;
      }
    }
  }
  while (j < line.length && (MARKS_SET.has(line.charAt(j)) || GLUED_START_TAIL.has(line.charAt(j)))) j++;
  while (j < line.length && isWsChar(line.charAt(j))) j++;
  return line.slice(0, wsEnd) + line.slice(j);
}

/**
 * The exact word glued to real text at the end of a line ("…done. NO_REPLY", "…done.NO_REPLY").
 * Linear equivalent of `/(?<![_0-9])[MARKS]*NO_REPLY[MARKS.!]*\s*$/`.
 */
function stripGluedEnd(line: string): string {
  const idx = line.lastIndexOf(NO_REPLY);
  if (idx === -1) return line;
  let j = idx + NO_REPLY.length;
  while (j < line.length && (MARKS_SET.has(line.charAt(j)) || line.charAt(j) === "." || line.charAt(j) === "!")) j++;
  while (j < line.length && isWsChar(line.charAt(j))) j++;
  if (j !== line.length) return line;
  let i = idx;
  while (i > 0 && MARKS_SET.has(line.charAt(i - 1))) i--;
  let cut = i;
  while (cut <= idx && cut > 0) {
    const prev = line.charAt(cut - 1);
    if (prev === "_" || (prev >= "0" && prev <= "9")) cut++;
    else break;
  }
  if (cut > idx) return line;
  return line.slice(0, cut);
}

/**
 * A line still being written that could end as the glued word ("…done. NO_RE"): held while it could.
 * Linear equivalent of `/(?<![_0-9a-z])[MARKS]*N(?:O(?:_(?:R(?:E(?:P(?:L(?:Y)?)?)?)?)?)?)?[MARKS.!]*$/`.
 */
function stripPartialEnd(line: string): string {
  let end = line.length;
  while (
    end > 0 &&
    (MARKS_SET.has(line.charAt(end - 1)) || line.charAt(end - 1) === "." || line.charAt(end - 1) === "!")
  )
    end--;
  const minK = Math.max(0, end - NO_REPLY.length);
  let nPos = -1;
  for (let k = minK; k < end; k++) {
    if (line.charAt(k) === "N" && NO_REPLY.startsWith(line.slice(k, end))) {
      nPos = k;
      break;
    }
  }
  if (nPos === -1) return line;
  let i = nPos;
  while (i > 0 && MARKS_SET.has(line.charAt(i - 1))) i--;
  let cut = i;
  while (cut <= nPos && cut > 0) {
    const prev = line.charAt(cut - 1);
    if (prev === "_" || (prev >= "0" && prev <= "9") || (prev >= "a" && prev <= "z")) cut++;
    else break;
  }
  if (cut > nPos) return line;
  return line.slice(0, cut);
}

const stripGlued = (line: string) => (line.includes(NO_REPLY) ? stripGluedEnd(stripGluedStart(line)) : line);

function stripLines(text: string): string {
  const kept: string[] = [];
  for (const line of text.split("\n")) {
    if (!isSentinelLine(line)) kept.push(stripGlued(line));
  }
  return kept.join("\n");
}

/**
 * What of `text` may be shown. Lines that are only the word go, and the word
 * glued to the start or end of a line is cut. While streaming (`final` false)
 * the line being written is held while it could still become the word, and so
 * is a trailing piece that could be the glued word: streamed text never shows
 * it. What was shown stays a prefix of what is shown later.
 */
export function visibleText(text: string, final: boolean): string {
  if (final) {
    if (isTruncatedSentinel(text)) return "";
    if (!SENTINEL_HINT.test(text)) return text;
    return stripLines(text);
  }
  const lastNl = text.lastIndexOf("\n");
  const closed = lastNl >= 0 ? text.slice(0, lastNl) : "";
  const open = lastNl >= 0 ? text.slice(lastNl + 1) : text;
  let prefix = "";
  if (lastNl >= 0) {
    if (!SENTINEL_HINT.test(closed)) {
      prefix = `${closed}\n`;
    } else {
      const kept: string[] = [];
      for (const line of closed.split("\n")) {
        if (!isSentinelLine(line)) kept.push(stripGlued(line));
      }
      prefix = kept.length > 0 ? `${kept.join("\n")}\n` : "";
    }
  }
  if (couldBeSentinelLine(open)) return prefix;
  const openClean = open.includes(NO_REPLY) ? stripGluedStart(open) : open;
  return prefix + stripPartialEnd(openClean);
}

/**
 * What a run posts beside the approval or secret it stops on. The card already says what it asks, so a line that
 * announces or repeats it ("I'll ask for X", "it's on the card") stays out of the conversation, where it would only
 * push the card up. A longer text is real work written in the same step, and it is posted. A question keeps what
 * leads to it: that text is its context, and it comes first.
 */
const PAUSE_LEAD_MIN_CHARS = 280;
export const pauseLead = (text: string) => (text.length >= PAUSE_LEAD_MIN_CHARS ? text : "");

/** The text without the sentinel, trimmed: what may be posted. */
export const stripSentinel = (text: string) => visibleText(text, true).trim();

/** Nothing but the sentinel (any variant, or the word cut short): there is nothing to post. */
export const isSentinelOnly = (text: string) => text.trim() !== "" && stripSentinel(text) === "";

/**
 * The model meant to stay quiet: only the word, or a note that closes with it
 * ("Nada novo desde ontem.\n\nNO_REPLY"). For runs that may stay quiet.
 */
export function endsWithSentinel(text: string) {
  if (isSentinelOnly(text)) return true;
  const trimmed = text.trim();
  const nl = trimmed.lastIndexOf("\n");
  const last = nl >= 0 ? trimmed.slice(nl + 1) : trimmed;
  return isSentinelLine(last) || stripGluedEnd(last) !== last;
}

// ── The `pass` tool ──────────────────────────────────────────────────────────

/**
 * The built-in `pass` tool: no scope, listed in runs that start able to pass
 * (`loadReplyPolicy`), and in them for good, continuations included: a
 * thinking block replayed after a change to `tools` is a 400 on Claude, so
 * once a person is owed an answer the tool refuses instead of leaving the
 * list. It changes nothing: `data.passed` tells the engine to end the run
 * without a message (a step keeps the reason; `agent.passed`).
 */
export function createPassToolSource(): ToolSource {
  const tool: ToolDefinition = {
    name: PASS_TOOL,
    description:
      "Stay quiet: end your turn without posting anything. Only when no person called you by name: use it when you have nothing to add, another agent already answered, or another agent's mention needs nothing from you. Give a short reason (for the record, nobody sees it in the chat). Then end your turn without any text.",
    scope: "",
    inputSchema: {
      type: "object",
      properties: { reason: { type: "string", maxLength: 300 } },
      additionalProperties: false,
    },
    describe: () => ({ title: "Stay quiet" }),
    async execute(input, ctx) {
      const policy = await loadReplyPolicy(ctx.db, ctx.orgId, ctx.runId);
      if (!policy?.mayPass) {
        return { content: "You were addressed directly: answer the person instead.", isError: true };
      }
      const reason = typeof input.reason === "string" ? cutText(input.reason.trim(), 300) : "";
      return {
        content: `Passed: nothing is posted. End your turn now with only ${NO_REPLY}.`,
        data: { passed: { reason } },
      };
    },
  };
  return {
    name: "reply-policy",
    tools: async (ctx) =>
      (await loadReplyPolicy(ctx.db, ctx.orgId, ctx.runId).catch(() => null))?.listsPass ? [tool] : [],
  };
}

// ── Others already answered ──────────────────────────────────────────────────

/**
 * Other agents' replies to the same message posted after it (where this run
 * answers): a run brought in reads them before its first call, so it can pass
 * instead of answering twice. Its context only goes up to the trigger.
 */
export async function repliesAfterTrigger(
  db: Executor,
  run: Pick<AgentRun, "orgId" | "agentId" | "channelId">,
  trigger: Pick<Message, "id" | "createdAt">,
  threadId: string | null,
): Promise<string | null> {
  const rows = await db
    .select({ body: messages.body, name: agents.name, handle: agents.handle })
    .from(messages)
    .innerJoin(agents, eq(agents.id, messages.authorAgentId))
    .where(
      and(
        eq(messages.orgId, run.orgId),
        eq(messages.channelId, run.channelId),
        threadId ? eq(messages.threadId, threadId) : isNull(messages.threadId),
        eq(messages.authorType, "agent"),
        ne(messages.authorAgentId, run.agentId),
        gte(messages.createdAt, trigger.createdAt),
        sql`${messagePosition} > ${messagePositionOf(run.orgId, run.channelId, trigger.id)}`,
        isNull(messages.deletedAt),
      ),
    )
    .orderBy(asc(messages.createdAt), asc(messages.id))
    .limit(5);
  if (rows.length === 0) return null;
  return rows
    .map((m) => `[Meanwhile ${m.name} (@${m.handle}) replied here]: ${cutText(stripSentinel(m.body), 4000)}`)
    .join("\n\n");
}
