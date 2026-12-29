import { channelTopic, chatActivityTopic, orgTopic, type PubSub, typingTopic, userTopic } from "@dougbot/adapters";
import { modelProvider } from "@dougbot/providers";
import type * as AppApi from "@dougbot/ui/app-api";
import { plainLines } from "@dougbot/ui/markdown";
import type { AgentActionView } from "./agent-actions";
import type { ConnectIntent } from "./ai-intent";
import type { ApprovalView } from "./approvals";
import type { ArtifactView } from "./artifacts";
import type { BlockStateView } from "./block-state";
import type { ChoicesView, PollView } from "./blocks";
import type { BrowserHandoffView } from "./browser/handoff";
import { invalidateRecentMessageByChannel, markOrgResource } from "./cache";
import type { CalendarEventView, CalendarProposalView } from "./calendar";
import type { FeedbackOfferView } from "./feedback-offers";
import type { IssueActivityView, IssueView } from "./issues";
import type { FileComment } from "./live/comments";
import type { MachineTaskView } from "./machine-tasks";
import { oneLine } from "./mail/text";
import type { MeetingSegmentView, MeetingSessionView } from "./meetings";
import type { MessageMemory } from "./message-memories";
import type { MessageView, ReactionCount } from "./messages";
import type { PhoneCallView } from "./phone-calls";
import { stripSentinel } from "./reply-policy";
import type { TeamProposalCard } from "./team-proposals";
import { redactCredentials } from "./tool-detail";
import type { WorkView } from "./works";

/** What a memory tool changed, for the "memory updated" card (persisted in the reply's `meta.memoryUpdates`). */
export interface MemoryUpdate extends AppApi.MemoryUpdate {
  /** `memory.remembered` | `memory.updated` | `memory.forgot` | `memory.proposed`: the app's own words, with `params`. */
  code?: string;
  params?: { text: string; previousText?: string | null };
}

import type { AgentQuestion } from "./questions";
import type { AgentRun, RunStatus } from "./runs";
import type { SecretRequestView } from "./secrets";
import type { ThreadChange, ThreadInfo, ThreadState } from "./threads";

/** Which step of the router's chain picked the agents for a message nobody mentioned (ADR 0074). */
export type DecidedBy = AppApi.DecidedBy;
type RouterRule = AppApi.RouterRule;

/** Why a routed message reached no agent: no step could read it, and no rule fit (`strategy` `none`). */
export const MENTION_NEEDED = "mention_needed";

/** The most a step line says of what the agent wrote: one short line, cut with "…". */
const STEP_WORDS_MAX = 120;
/** How much of a stretch is kept for it: its first sentence is all that is read. */
export const STEP_HELD_MAX = 600;

/**
 * What each run executing here wrote since its last call, held out of the chat (`createTurnText`): the words of its
 * next call's step line (`takeStepWords`), never posted.
 */
const stepHeld = new Map<string, string>();

export function holdStepWords(runId: string, text: string) {
  const held = text.slice(0, STEP_HELD_MAX);
  if (held.trim()) stepHeld.set(runId, held);
  else stepHeld.delete(runId);
}

/**
 * The step's words, once: the first sentence of what it wrote before the call, plain, on one short line, with no
 * credential (a key, a token in an address) and never the silence word.
 */
export function takeStepWords(runId: string): string | undefined {
  const held = stepHeld.get(runId);
  stepHeld.delete(runId);
  const line = held ? (plainLines(redactCredentials(stripSentinel(held)).replace(/\p{Cc}/gu, " "))[0] ?? "") : "";
  const sentence = /^.+?[.!?…:](?=\s|$)/u.exec(line)?.[0] ?? line;
  return oneLine(sentence.replace(/[.:]$/, ""), STEP_WORDS_MAX) || undefined;
}

/** Who hears that a call of a run is about to start, on this server (the turn that runs it): what it wrote before it. */
const callStarts = new Map<string, () => void>();

export function onCallStarting(runId: string, heard: () => void): () => void {
  callStarts.set(runId, heard);
  return () => {
    if (callStarts.get(runId) === heard) callStarts.delete(runId);
  };
}

/** A call of this run starts now, through the bridge or in the loop (`onCallStarting`). */
export const callStarting = (runId: string) => callStarts.get(runId)?.();

const RULES = new Set(["reply", "only_agent", "follow_up", "coordinator", "default", "alone", "lead"]);

/**
 * `DecidedBy` from a stored decision's `strategy` (`jev`, `llm:<model>`, `plan:<kind>`, `rule:<name>`). Undefined
 * for anything else: a mention's judge, or a decision from before the chain.
 */
export function decidedByOf(strategy: string, authorUserId: string | null): DecidedBy | undefined {
  if (strategy === "jev") return { step: "jev" };
  const [step, rest = ""] = strategy.split(/:(.*)/s);
  if (step === "llm" && rest) return { step: "model", model: rest, provider: modelProvider(rest) ?? "" };
  if (step === "plan" && authorUserId && (rest === "claude_code" || rest === "codex")) {
    return { step: "plan", brand: rest === "codex" ? "chatgpt" : "claude", ownerId: authorUserId };
  }
  if (step === "rule" && RULES.has(rest)) return { step: "rule", rule: rest as RouterRule };
  return undefined;
}

/**
 * Real-time events sent to WebSocket clients subscribed to a channel. The
 * database is the source of truth; events only tell clients what changed.
 * Documented for the web app in docs/adr/0010-realtime.md.
 */
/** `threadId` null on agent events = the main timeline (DMs are flat). */
export type ChannelEvent =
  | AppApi.ConversationEvent
  | AppApi.MessageCreated<MessageView>
  | (AppApi.RunWait &
      AppApi.RunEvent<"agent.run"> & {
        status: RunStatus;
        /** Background work (a routine's run): not the conversation's "working" indicator. */
        background?: true;
        error?: string;
      })
  /**
   * An agent will answer (mention, DM, router pick, or a run was claimed):
   * show "thinking" right away. `runId` is null when announced at post time,
   * before the run exists.
   */
  | (AppApi.RunEvent<"agent.thinking", string | null, string | null> & {
      /** Background work (a routine's run): not the conversation's "working" indicator. */
      background?: true;
      /** A generation requested by the message (`generationHint`), before its tool call. */
      image?: true;
      video?: true;
    })
  /** A long work changed (ADR 0121): moved, updated, waiting, queued or ended. Its anchor's line redraws from `work`. */
  | (AppApi.RunEvent<"agent.work", string | null, string | null> & { work: WorkView })
  /** The agent stopped (done, failed or waiting for approval). */
  | (AppApi.RunEvent<"agent.idle"> & {
      background?: true;
    })
  | (AppApi.FinishedRun & { background?: true })
  /**
   * A person's message went to the agent's task already in progress (one
   * active run per agent and conversation): it reads it at its next step.
   * `now`: the person asked it to stop and read it now ("Parar e mandar"): its current model
   * call is cut short. `stop`: the message asked to stop, and the run is being canceled (it can
   * arrive in a second event, after the stop judge).
   */
  | (AppApi.RunEvent<"agent.run.steered"> & {
      messageId: string;
      now?: true;
      stop?: boolean;
      /** Into a run waiting for its computer: in line for room (`queued`) or for it to come back (`away`). */
      computer?: "queued" | "away" | "line";
      /** Into a run waiting on its plan's limit or its budget. */
      usage?: "plan" | "budget";
    })
  | AppApi.RunReadEvent
  /**
   * A person pressed "Continuar" under a stopped reply (`messageId`): `newRunId` picks up where
   * `runId` stopped (its reply's `meta.canceled.continuedRunId`, or `meta.stepLimit.continuedRunId` after
   * its step limit), so every app hides the button.
   */
  | (AppApi.RunEvent<"run.continued"> & {
      newRunId: string;
      messageId: string;
    })
  /** A person stopped the run (`POST …/runs/{id}/cancel`): drop "pensando…" now; its text so far follows as a message. */
  | (AppApi.RunEvent<"run.canceled"> & {
      byUserId: string;
      /** The agent that stopped it at that person's word (the right hand). */
      byAgentId?: string;
    })
  /** Who saw a message and who will answer (receipts). No router scores here. */
  | (AppApi.RoutedMessage & { autoOpen?: true })
  | { type: "message.claimed"; channelId: string; messageId: string; agentId: string; runId: string }
  | AppApi.HandledMessage
  /** An agent changed its memory because a person asked (with an undo). */
  | (AppApi.RunEvent<"memory.updated"> & {
      update: MemoryUpdate;
    })
  /** An agent asked a person something (`ask_user`), or the question was answered or expired. */
  | (AppApi.ThreadEvent<"question.asked" | "question.answered"> & {
      question: AgentQuestion;
    })
  /** An agent asked a person for a secret for its computer (ADR 0027), or the request closed. Never the value. */
  | (AppApi.ThreadEvent<"secret.requested" | "secret.updated"> & {
      secretRequest: SecretRequestView;
    })
  /** An agent's browser handoff changed (ADR 0040 §6): someone took control, or it ended. The card is `meta.browserHandoff`. */
  | (AppApi.ThreadEvent<"browser.handoff.updated"> & {
      handoff: BrowserHandoffView;
    })
  /** An issue of this channel was created or changed, or got a comment. */
  | { type: "issue.created" | "issue.updated"; channelId: string; issue: IssueView }
  | { type: "issue.deleted"; channelId: string; issueId: string; number: number }
  | { type: "issue.comment"; channelId: string; issueId: string; activity: IssueActivityView }
  /** An event of this channel's calendar was created. */
  | { type: "calendar.event_created" | "calendar.event_updated"; channelId: string; event: CalendarEventView }
  /** An agent's event proposal was confirmed or dismissed: its card (`meta.calendarProposal`) as it is now. */
  | (AppApi.MessageEvent<"calendar.proposal.updated"> & {
      proposal: CalendarProposalView;
    })
  /** An event (or some of its occurrences: `scope`) was deleted. */
  | {
      type: "calendar.event_deleted";
      channelId: string;
      eventId: string;
      scope: "this" | "following" | "all";
      occurrenceStart?: string;
    }
  /** A file was created or got a new version (Drive preview card). */
  | { type: "artifact.created" | "artifact.updated"; channelId: string; artifact: ArtifactView }
  /** A file was deleted (it shows as removed; restorable for 30 days). */
  | { type: "artifact.deleted"; channelId: string; artifactId: string }
  /** Who is in a live file changed (ADR 0196 §5): its cards ask `…/live/presence` again. Ids only. */
  | { type: "live.presence"; channelId: string; artifactId: string }
  /** A sensitive action waits for a person (`approval.created`) or was decided/expired (`approval.decided`). */
  | { type: "approval.created" | "approval.decided"; channelId: string; approval: ApprovalView }
  /** External meeting bot session state or participants changed (docs/adr/doug-0126-meeting-bot.md). */
  | { type: "meeting.updated"; channelId: string; threadId: string | null; session: MeetingSessionView }
  /** A new transcribed segment or gap marker arrived from an external meeting session. */
  | (AppApi.ThreadEvent<"meeting.segment"> & {
      sessionId: string;
      segment: MeetingSegmentView;
    })
  /** A Doug phone call progressed, transcribed a line, was taken over, or ended (docs/adr/doug-0035-phone-calls.md). */
  | { type: "phone.call"; channelId: string; call: PhoneCallView }
  /**
   * A thread's state, title or context changed (ADR 0029). `thread` is the
   * fresh view when the server has it at hand (a reply that reopened a closed
   * thread sends only `state`). `messageIds`: messages that left the channel
   * (`moved`) or came back (`returned`).
   */
  | (AppApi.ThreadEvent<"thread.updated", string> & {
      change: ThreadChange;
      state?: ThreadState;
      /** Without `following` (each person reads their own from the API). */
      thread?: Omit<ThreadInfo, "following" | "unread" | "task">;
      messageIds?: string[];
    })
  /** Someone reacted or took a reaction back: the message's reactions now (replace, don't merge). */
  | { type: "message.reactions"; channelId: string; messageId: string; reactions: ReactionCount[] }
  /** A vote came in or the poll closed (ADR 0113). */
  | { type: "poll.updated"; channelId: string; poll: PollView }
  /** Someone changed what a live block shows, for everyone (ADR 0113): the newest `rev` wins. */
  | { type: "block.state"; channelId: string; block: BlockStateView }
  /** A choice card was answered (ADR 0124). */
  | { type: "choices.updated"; channelId: string; choices: ChoicesView }
  /** An agent saved something to memory from this person's message: its current memory marks. */
  | { type: "message.memories"; channelId: string; messageId: string; memories: MessageMemory[] }
  /**
   * A comment on a live file was carried out or opened again (docs/adr/doug-0152-comments-the-agent-carries-out.md):
   * the message's `meta.comment` now (replace, don't merge).
   */
  | (AppApi.MessageEvent<"message.comment"> & {
      comment: FileComment;
    })
  /**
   * Act with undo (ADR 0037 round 2): the receipts of an agent's message
   * changed (they were linked to it, or someone undid or redid one). `actions`
   * is the message's whole list now (replace, don't merge).
   */
  | (AppApi.MessageEvent<"message.actions"> & {
      actions: AgentActionView[];
    })
  /**
   * A background task on a connected computer started, reported progress
   * (last line, files, elapsed), ended, was interrupted or resumed (ADR 0029).
   * `task` is its whole view (replace, don't merge); `threadId` null = main timeline.
   */
  | { type: "machine.task"; channelId: string; threadId: string | null; task: MachineTaskView }
  /**
   * A mission changed (ADR 0029): status, plan, participants, owner,
   * computer, a decision, a review, a suggestion, a task, a file edited on
   * the machine. `change` says what; small details ride along (`decision`,
   * `review`, `messageId`…); clients refetch `GET …/missions/{missionId}` for
   * the rest. `threadId` is the mission's home thread.
   */
  | {
      type: "mission.updated";
      channelId: string;
      threadId: string;
      missionId: string;
      status: "proposed" | "active" | "paused" | "done" | "canceled" | "awaiting_close";
      change: string;
      [key: string]: unknown;
    }
  /**
   * An agent's proposal of a new agent was decided (ADR 0081): what changed on its card (`meta.actionCard`). The
   * draft stays on the message: its instructions alone can be past a NOTIFY payload's limit.
   */
  | (AppApi.MessageEvent<"agent.proposal.updated"> & {
      state: "pending" | "creating" | "created" | "denied" | "superseded";
      agentId: string | null;
      decidedByUserId: string | null;
      decidedAt: string | null;
      /** Sent to whoever may create agents ("Pedir a um admin", ADR 0137). */
      askedAt?: string;
      /** Created in one click: the lines of its draft it got (ids only). */
      applied?: { channelIds: string[]; connectionIds: string[]; mailAccountIds: string[]; machineIds?: string[] };
      /** The routine made with it. */
      routineId?: string | null;
    })
  /** The right hand's team card changed (created, failed, adjusted, dismissed, undone, replaced): the whole card. */
  | (AppApi.MessageEvent<"team.proposal.updated"> & {
      card: TeamProposalCard;
    })
  /** A catalog action's card of the right hand was applied, dismissed or sent to whoever may: the whole card. */
  | (AppApi.MessageEvent<"action_card.updated"> & {
      card: Record<string, unknown>;
    })
  /** A device wait's card ended or changed (bring your own devices): the message's whole `meta.deviceWait` now. */
  | (AppApi.MessageEvent<"device_wait.updated"> & {
      deviceWait: Record<string, unknown>;
    })
  /** A report an agent offered was sent or put away (ADR 0160 §12): the message's whole `meta.feedbackOffer` now. */
  | (AppApi.MessageEvent<"feedback_offer.updated"> & {
      offer: FeedbackOfferView;
    })
  /** The right hand looked at a card for someone (ADR 0139): its `meta.actionCard.delegate` now (null: nothing to say). */
  | (AppApi.MessageEvent<"card.delegate"> & {
      delegate: Record<string, unknown> | null;
    });

const INLINE_LIMIT = 6000;

const EPHEMERAL_CHANNEL_EVENTS = new Set([
  "agent.draft",
  "agent.delta",
  "agent.reasoning",
  "agent.typing",
  "agent.thinking",
  "agent.idle",
  "agent.plan",
  "agent.step",
  "agent.tool.start",
  "agent.tool.output",
  "agent.tool.end",
  "agent.consult",
  "agent.consulted",
  "user.typing",
  "channel.read",
  "message.created",
  "browser.frame",
  "browser.pointer",
]);

export async function publishChannelEvent(pubsub: PubSub | undefined, event: ChannelEvent): Promise<void> {
  if (!EPHEMERAL_CHANNEL_EVENTS.has(event.type)) {
    const noopRouted =
      event.type === "message.routed" &&
      event.strategy === "none" &&
      event.seenBy.length === 0 &&
      event.pickedBy.length === 0 &&
      !event.runs?.length &&
      !event.blocked?.length &&
      !event.referenced?.length &&
      !event.decidedBy &&
      !event.reason;
    if (!noopRouted) {
      const messageId = "messageId" in event && typeof event.messageId === "string" ? event.messageId : undefined;
      invalidateRecentMessageByChannel(event.channelId, messageId);
    }
  }
  if (!pubsub) return;
  try {
    await pubsub.publish(channelTopic(event.channelId), event);
  } catch {
    // Real-time is best effort: clients catch up from the API on reconnect.
  }
}

/** How long "está digitando…" or "gravando áudio…" lasts without another frame. */
export const TYPING_TTL_MS = 5000;

/**
 * "Marina está digitando…", or "Marina está gravando áudio…" with `kind: "voice"`: to the conversation's apps for
 * `TYPING_TTL_MS`, and on `typingTopic` for an agent's quiet window (ADR 0112), which counts both alike.
 */
export async function publishTyping(
  pubsub: PubSub,
  { kind, ...where }: { channelId: string; threadId: string | null; userId: string; kind?: "voice" },
) {
  const event: ChannelEvent = { type: "user.typing", ...where, ttlMs: TYPING_TTL_MS, ...(kind ? { kind } : {}) };
  await Promise.all(
    [channelTopic(where.channelId), typingTopic].map((topic) => pubsub.publish(topic, event).catch(() => {})),
  );
}

/** `activity: false`: a message changed in place, which the conversation lists don't hear (nothing new to count). */
export async function publishMessageCreated(
  pubsub: PubSub,
  message: MessageView,
  options: { activity?: boolean; orgId?: string; pageUpdated?: true } = {},
) {
  // Plain posts already appended to the page. Other publishers include in-place edits as well as new rows.
  if (!options.pageUpdated && !message.threadId)
    invalidateRecentMessageByChannel(message.channelId, message.id, options.orgId);
  const inline = Buffer.byteLength(JSON.stringify(message)) <= INLINE_LIMIT;
  const authorUserId = message.author.type === "person" ? message.author.id : null;
  await publishChannelEvent(pubsub, {
    type: "message.created",
    channelId: message.channelId,
    messageId: message.id,
    ...(inline ? { message } : { threadId: message.threadId, agentRunId: message.agentRunId, authorUserId }),
  });
  if (options.activity === false) return;
  try {
    await pubsub.publish(chatActivityTopic, {
      type: "channel.activity",
      ...(options.orgId ? { orgId: options.orgId } : {}),
      channelId: message.channelId,
      threadId: message.threadId,
      authorUserId,
      mentionedUserIds: message.mentionedUserIds,
    });
  } catch {
    // Best effort: the lists catch up when they're read again.
  }
}

/** Receipts of a routed message (`message.routed`), then "thinking" for each run it started, where it answers. */
export async function publishRouted(
  pubsub: PubSub | undefined,
  message: { id: string; channelId: string; threadId: string | null; body?: string },
  routed: {
    runs: Pick<AgentRun, "id" | "agentId" | "threadRootId" | "triggerMessageId" | "replyInThread">[];
  } & Pick<AppApi.RoutedMessage, "strategy" | "seenBy" | "reason" | "decidedBy" | "referenced"> &
    Partial<ConnectIntent>,
) {
  const { strategy, seenBy, runs, reason, decidedBy, referenced, ...intent } = routed;
  await publishChannelEvent(pubsub, {
    type: "message.routed",
    channelId: message.channelId,
    messageId: message.id,
    seenBy,
    pickedBy: runs.map((r) => r.agentId),
    runs: runs.map((r) => ({ agentId: r.agentId, runId: r.id })),
    strategy,
    ...(referenced?.length ? { referenced } : {}),
    ...(reason ? { reason } : {}),
    ...(decidedBy ? { decidedBy } : {}),
    ...intent,
  });
  // Loaded on call: imported at the top, runs.ts closes a cycle back to this module that breaks the engine's start-up.
  const { replyThreadOf } = await import("./runs");
  const { generationHint } = await import("./quick-ack");
  const hint = message.body ? generationHint(message.body) : undefined;
  for (const run of runs) {
    await publishChannelEvent(pubsub, {
      type: "agent.thinking",
      channelId: message.channelId,
      threadId: replyThreadOf(run),
      agentId: run.agentId,
      runId: run.id,
      ...hint,
    });
  }
}

/**
 * Organization events, consumed by the WebSocket server (not sent to clients
 * verbatim). A membership change drops the affected subscriptions at once
 * instead of waiting for a reconnect (docs/adr/0010-realtime.md).
 */
export type OrgEvent =
  /**
   * `userId` left or was removed: from one channel (`channelId`), or from the whole organization. `quiet` when it
   * wasn't someone else taking them out (they left, deleted their account, or were blocked): their apps say nothing.
   */
  | { type: "membership.revoked"; orgId: string; userId: string; channelId?: string; quiet?: true }
  /** The channel is gone for everyone. */
  | { type: "channel.archived"; orgId: string; channelId: string }
  /** Something every member of the org may see (org-wide issues, calendar): forwarded as `scope: "org"`. */
  | { type: "org.broadcast"; orgId: string; event: { type: string; [key: string]: unknown } };

/**
 * An org broadcast: an owner (`by`) deleted the workspace. It is read-only now (its people's sockets stay open), and it
 * goes for good at `dueAt` unless an owner restores it first.
 */
export type OrgDeletingEvent = {
  type: "org.deleting";
  orgId: string;
  dueAt: string;
  by: { id: string; name: string };
};

export async function publishOrgEvent(pubsub: PubSub | undefined, event: OrgEvent): Promise<void> {
  if (!pubsub) return;
  try {
    await pubsub.publish(orgTopic(event.orgId), event);
  } catch {
    // Best effort; access is still re-checked on every subscribe and HTTP request.
  }
}

/**
 * A routine's runs changed (one was queued, started or ended): the apps that show its runs fetch them again. Only its
 * id goes out; what each person may see of it stays behind the routines' own endpoints.
 */
export const publishRoutineRuns = (pubsub: PubSub | undefined, orgId: string, routineId: string) =>
  publishOrgEvent(pubsub, { type: "org.broadcast", orgId, event: { type: "routine.runs", orgId, routineId } });

/**
 * Something in the workspace's Vault changed (ADR 0144): an item, a connection, a sync. Nothing else goes out, not
 * even which item: each app fetches again what its person may see.
 */
export type VaultChangedEvent = { type: "vault.changed"; orgId: string };

export const publishVaultChanged = (pubsub: PubSub | undefined, orgId: string) => {
  markOrgResource(orgId, "vaultItems");
  return publishOrgEvent(pubsub, {
    type: "org.broadcast",
    orgId,
    event: { type: "vault.changed", orgId } satisfies VaultChangedEvent,
  });
};

/**
 * The team changed (an agent made, renamed, given a look, archived, back or deleted): the apps read their lists again.
 * Nothing else goes out: what each person may see of it stays behind the agents' own endpoints.
 */
export const publishAgentsChanged = (pubsub: PubSub | undefined, orgId: string) =>
  publishOrgEvent(pubsub, { type: "org.broadcast", orgId, event: { type: "agents.changed" } });

/**
 * A channel was made, renamed, archived, back or deleted, or its members changed. On the org's topic, unlike
 * `channel.member_*`: a channel made a moment ago has nobody subscribed to it yet. Same contract as the agents': no ids.
 */
export const publishChannelsChanged = (pubsub: PubSub | undefined, orgId: string) =>
  publishOrgEvent(pubsub, { type: "org.broadcast", orgId, event: { type: "channels.changed" } });

/**
 * A list any member may have open changed: the Drive's files (saved, changed, moved, deleted, restored), the calendar,
 * the routines, or agents' memories learned in the background. Same contract as the agents': no ids, each app reads
 * again what its person may see.
 */
export const publishListChanged = (
  pubsub: PubSub | undefined,
  orgId: string,
  list: "artifacts" | "calendar" | "routines" | "memory" | "kanban" | "crm" | "local_apps",
) => publishOrgEvent(pubsub, { type: "org.broadcast", orgId, event: { type: `${list}.changed` } });

/** An event for one person (forwarded to every connection they have open in that organization). */
export type UserEvent = { type: string; [key: string]: unknown };

export async function publishUserEvent(pubsub: PubSub | undefined, orgId: string, userId: string, event: UserEvent) {
  if (!pubsub) return;
  try {
    await pubsub.publish(userTopic(orgId, userId), event);
  } catch {}
}

export async function publishMeetingUpdated(
  pubsub: PubSub | undefined,
  input: { channelId: string; threadId: string | null; session: MeetingSessionView },
): Promise<void> {
  if (!pubsub) return;
  await publishChannelEvent(pubsub, {
    type: "meeting.updated",
    channelId: input.channelId,
    threadId: input.threadId,
    session: input.session,
  });
}

export async function publishMeetingSegment(
  pubsub: PubSub | undefined,
  input: { channelId: string; threadId: string | null; sessionId: string; segment: MeetingSegmentView },
): Promise<void> {
  if (!pubsub) return;
  await publishChannelEvent(pubsub, {
    type: "meeting.segment",
    channelId: input.channelId,
    threadId: input.threadId,
    sessionId: input.sessionId,
    segment: input.segment,
  });
}

export async function publishPhoneCall(
  pubsub: PubSub | undefined,
  channelId: string,
  call: PhoneCallView,
): Promise<void> {
  if (!pubsub) return;
  await publishChannelEvent(pubsub, { type: "phone.call", channelId, call });
}

export async function publishPhoneCallerId(
  pubsub: PubSub | undefined,
  orgId: string,
  userId: string,
  payload: { number: string; verified: boolean },
): Promise<void> {
  if (!pubsub) return;
  await publishUserEvent(pubsub, orgId, userId, { type: "phone.caller_id", ...payload });
}
