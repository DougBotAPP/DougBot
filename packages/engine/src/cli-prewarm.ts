import {
  BRAIN_PREWARM_PROTOCOL,
  CODEX_PREWARM_PROTOCOL,
  FIRST_TURN_PREWARM_PROTOCOL,
  type FirstTurnPrewarm,
  supportsDeferredSystem,
} from "@dougbot/adapters/machine-protocol";
import type { Database } from "@dougbot/db";
import { and, desc, eq, gt, inArray, isNull, ne, schema, sql } from "@dougbot/db";
import { ACCESS_COLUMNS, canTalkTo, speakerOf, workingsOpenTo } from "./audience";
import { autoApplied, pinnedPlanChoice, READ_ANSWER_EFFORT, rightHandOnSmallPlan } from "./auto-model";
import { contextFields } from "./brains/claude-code";
import {
  brainEffortFor,
  brainModelFor,
  brainSpeedFor,
  computerBrainUnavailable,
  ownSignInProven,
  planThinksFor,
} from "./brains/select";
import { requireChannelAccess } from "./channels";
import { fullTextAtHand } from "./cli-session/bindings";
import { reserveFirstTurn } from "./cli-session/first-turn";
import type { MachineHub } from "./machine-hub";
import { cliMcpPolicyForTurn } from "./machine-mcps";
import { can } from "./organizations";
import { ownSignInServes } from "./plan-access";
import { isRightHand } from "./right-hand";
import { workRefusal } from "./standing";
import { isT3CoderAgent } from "./t3-code/eligible";
import { asksOf, cliApprovalsLevel } from "./tools/run-policy";

/**
 * A person typing in a conversation where an agent thinks in a CLI session: its computer starts that
 * session's process now (`brain.prewarm`), so the turn their message starts finds it warm instead of waiting for the
 * CLI to start (a cold start took 0.44 s, p95 1.08 s, in half the interactive turns). Only a person's DM with one
 * agent or an explicit address to a member of the channel (docs/adr/doug-0095-idle-cli-sessions-and-process-cleanup.md).
 * A first turn can start an empty process on a compatible computer. Only a real turn can supply its instructions.
 */

/** A conversation asks about the same agent at most this often. */
export const PREWARM_EVERY_MS = 60_000;
/**
 * Sessions whose last turn is older than this aren't warmed: the conversation moved on. A day, as long as the runner
 * keeps a launch (`PREWARM_LAUNCH_MS`): a fifth of the people who came back to an agent's DM in a day did so after 6 h.
 */
export const PREWARM_RECENT_MS = 24 * 60 * 60_000;
/** At most this many agents' sessions per conversation (the router picks up to two). */
export const PREWARM_AGENTS = 2;
/** Conversations remembered for `PREWARM_EVERY_MS`; past it the oldest are forgotten. */
const ASKED_KEPT = 2000;

export interface TypingIn {
  orgId: string;
  channelId: string;
  threadId: string | null;
  /** A completed leading @address in a channel. The socket supplies the authenticated person. */
  mention?: { agentId: string; userId: string };
  /** From the socket, never from the typing frame. A first turn in a DM needs the actual sender too. */
  personId?: string;
}

export interface CliPrewarm {
  /** A typing frame came in; resolves with the sessions whose computer was asked (tests). */
  typing(where: TypingIn): Promise<number>;
}

const UUIDV7_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const THREAD_PARTITION_PAD_MS = 15 * 60_000;

/** Extracts a bounded `[ts - 15m, ts + 15m]` window from a UUIDv7 so Postgres prunes monthly `messages` partitions. */
function threadIdWindow(id: string): { from: Date; to: Date } | null {
  if (!UUIDV7_RE.test(id)) return null;
  const ms = Number.parseInt(id.slice(0, 8) + id.slice(9, 13), 16);
  if (!Number.isFinite(ms) || ms < 1_577_836_800_000) return null;
  return { from: new Date(ms - THREAD_PARTITION_PAD_MS), to: new Date(ms + THREAD_PARTITION_PAD_MS) };
}

async function canWarmAgent(db: Database, where: TypingIn, mention: NonNullable<TypingIn["mention"]>) {
  const { agentId, userId } = mention;
  const { orgId, channelId, threadId } = where;
  const { channel, membership } = await requireChannelAccess(db, userId, orgId, channelId);
  if (
    (channel.kind !== "channel" && channel.kind !== "dm") ||
    (!where.mention && channel.kind !== "dm") ||
    (!threadId && channel.replyInThreads) ||
    workRefusal(membership.standing) ||
    !can(membership, "post")
  )
    return false;
  // A hint cannot name an agent from outside this channel, or another channel's session as a thread.
  const { agents, channelMembers, messages } = schema;
  const threadWin = threadId ? threadIdWindow(threadId) : null;
  const [present] = await db
    .select(ACCESS_COLUMNS)
    .from(channelMembers)
    .innerJoin(agents, eq(agents.id, channelMembers.agentId))
    .where(
      and(
        eq(agents.orgId, orgId),
        inArray(agents.brain, ["claude_code", "codex"]),
        eq(agents.cliSession, true),
        isNull(agents.operatorHoldAt),
        isNull(agents.archivedAt),
        isNull(agents.deletedAt),
        eq(channelMembers.orgId, orgId),
        eq(channelMembers.channelId, channelId),
        eq(channelMembers.agentId, agentId),
        threadId
          ? sql`exists(select 1 from ${messages} where ${messages.orgId} = ${orgId}::uuid
              and ${messages.channelId} = ${channelId}::uuid and ${messages.id} = ${threadId}::uuid
              ${threadWin ? sql`and ${messages.createdAt} >= ${threadWin.from} and ${messages.createdAt} <= ${threadWin.to}` : sql``}
              and ${messages.threadId} is null and ${messages.deletedAt} is null)`
          : undefined,
      ),
    )
    .limit(1);
  if (!present || !canTalkTo(present, userId, speakerOf(membership))) return false;
  // The warm session is the one that read the agent's private workings: not the one this person's message resumes.
  return workingsOpenTo(db, orgId, present, userId);
}

export function createCliPrewarm(deps: {
  db: Database;
  hub: Pick<MachineHub, "call" | "status">;
  toolsOnDemand?: boolean;
  now?: () => number;
}): CliPrewarm {
  const now = deps.now ?? Date.now;
  const asked = new Map<string, { at: number; agentId?: string }[]>();

  return {
    async typing(where) {
      const conversation = where.threadId ?? where.channelId;
      const { mention } = where;
      let recipient = mention;
      // The first keystroke often precedes the mention. It must not consume the channel's chance to warm.
      const key = `${where.orgId}:${where.channelId}:${conversation}:${mention ? "mention" : "dm"}`;
      const at = now();
      // Two people in the channel can be writing to different agents. Reserve a slot before any await,
      // so concurrent frames cannot start the same session twice or exceed the conversation limit.
      const recent = (asked.get(key) ?? []).filter((entry) => at - entry.at < PREWARM_EVERY_MS);
      if (recent.length >= PREWARM_AGENTS || recent.some((entry) => entry.agentId === mention?.agentId)) return 0;
      asked.delete(key);
      asked.set(key, [...recent, { at, ...(mention ? { agentId: mention.agentId } : {}) }]);
      for (const old of asked.keys()) {
        if (asked.size <= ASKED_KEPT) break;
        asked.delete(old);
      }
      let dmAgentId: string | null = null;
      if (mention) {
        if (!(await canWarmAgent(deps.db, where, mention).catch(() => false))) return 0;
      } else {
        // A person and one agent: whoever types there writes to it.
        const cm = schema.channelMembers;
        const [dm] = await deps.db
          .select({
            people: sql<number>`count(${cm.userId})`,
            agents: sql<number>`count(${cm.agentId})`,
            person: sql<string | null>`max(${cm.userId}::text)`,
            agent: sql<string | null>`max(${cm.agentId}::text)`,
          })
          .from(schema.channels)
          .innerJoin(cm, eq(cm.channelId, schema.channels.id))
          .where(
            and(
              eq(schema.channels.orgId, where.orgId),
              eq(schema.channels.id, where.channelId),
              eq(schema.channels.kind, "dm"),
            ),
          );
        if (!dm || Number(dm.people) > 1 || Number(dm.agents) !== 1) return 0;
        dmAgentId = dm.agent;
        if (dm.agent && dm.person && where.personId === dm.person) recipient = { userId: dm.person, agentId: dm.agent };
      }
      const s = schema.agentCliSessions;
      const rows = await deps.db
        .select({
          agentId: s.agentId,
          brain: s.brain,
          ownerUserId: schema.agents.ownerUserId,
          builtin: schema.agents.builtin,
          contextTokens: schema.agents.contextTokens,
          handle: schema.agents.handle,
          sessionId: s.sessionId,
          machineId: s.machineId,
          conversation: s.conversation,
        })
        .from(s)
        .innerJoin(schema.agents, eq(schema.agents.id, s.agentId))
        .where(
          and(
            eq(s.orgId, where.orgId),
            mention
              ? and(
                  eq(s.conversation, conversation),
                  eq(s.agentId, mention.agentId),
                  eq(s.machineId, schema.agents.machineId),
                  sql`not exists (select 1 from ${schema.conversationSessions} cs
                    where cs.org_id = ${where.orgId}::uuid and cs.channel_id = ${where.channelId}::uuid
                      and cs.started_at > ${s.createdAt})`,
                )
              : and(
                  ...(dmAgentId ? [eq(s.agentId, dmAgentId)] : []),
                  inArray(s.conversation, [...new Set([conversation, where.channelId])]),
                ),
            eq(schema.agents.orgId, where.orgId),
            isNull(schema.agents.operatorHoldAt),
            sql`((${s.brain} = 'claude_code' and ${schema.agents.brain} <> 'codex') or (
              ${s.brain} = 'codex' and ${schema.agents.brain} = 'codex'
              and ${s.machineId} = ${schema.agents.machineId}
              and ${s.accountId} is null and ${schema.agents.brainAccountId} is null
              and not exists (select 1 from ${schema.conversationSessions} cs
                where cs.org_id = ${where.orgId}::uuid and cs.channel_id = ${where.channelId}::uuid
                  and cs.started_at > ${s.createdAt})))`,
            ne(s.state, "closed"),
            gt(s.lastTurnAt, new Date(at - PREWARM_RECENT_MS)),
            isNull(schema.agents.archivedAt),
            isNull(schema.agents.deletedAt),
          ),
        )
        .orderBy(desc(s.lastTurnAt))
        .limit(PREWARM_AGENTS * 2);
      const warmCodex = async (agent: {
        agentId: string;
        handle: string;
        machineId: string;
        ownerUserId: string | null;
        builtin: string | null;
        contextTokens: number | null;
        sessionId?: string;
      }) => {
        const { orgId, channelId } = where;
        const { agentId, machineId } = agent;
        if (!recipient || recipient.agentId !== agentId || !agent.ownerUserId || isRightHand(agent)) return 0;
        if (agent.sessionId && !mention && !(await canWarmAgent(deps.db, where, recipient).catch(() => false)))
          return 0;
        const status = await deps.hub.status(machineId).catch(() => null);
        if (
          !status?.online ||
          status.paused ||
          status.standby ||
          status.mode === "system" ||
          status.orgId !== orgId ||
          status.protocol < CODEX_PREWARM_PROTOCOL ||
          !ownSignInServes({ pairedByUserId: status.pairedByUserId ?? null }, agent.ownerUserId) ||
          !ownSignInProven(status.executors, "codex") ||
          computerBrainUnavailable("codex", machineId, status, at)
        )
          return 0;
        const [canPlan, mcpPolicy] = await Promise.all([
          planThinksFor(deps.db, { orgId, ownerUserId: agent.ownerUserId }, machineId, undefined),
          cliMcpPolicyForTurn(deps.db, orgId, machineId, "codex"),
        ]);
        if (!canPlan || mcpPolicy?.enabled) return 0;
        const session =
          agent.sessionId ??
          reserveFirstTurn(
            deps.db,
            { orgId, channelId, conversation, agentId, userId: recipient.userId, machineId, brain: "codex" },
            at + PREWARM_EVERY_MS,
          );
        void deps.hub
          .call<"brain.prewarm">(machineId, {
            op: "brain.prewarm",
            agent: { id: agentId, handle: agent.handle },
            session,
            codex: contextFields(status.protocol, { contextTokens: agent.contextTokens ?? undefined }, "codex"),
          })
          .catch(() => undefined);
        return 1;
      };
      if (!rows.length && recipient) {
        if (!mention && !(await canWarmAgent(deps.db, where, recipient).catch(() => false))) return 0;
        const { orgId, channelId } = where;
        const { agentId, userId } = recipient;
        const a = schema.agents;
        // A missing eligible resume can also mean an old, moved or retired session. Never predict a replacement.
        const [agent] = await deps.db
          .select({
            orgId: a.orgId,
            handle: a.handle,
            role: a.role,
            houseTemplate: a.houseTemplate,
            name: a.name,
            ownerUserId: a.ownerUserId,
            machineId: a.machineId,
            builtin: a.builtin,
            model: a.model,
            brain: a.brain,
            brainModel: a.brainModel,
            brainEffort: a.brainEffort,
            brainSpeed: a.brainSpeed,
            contextTokens: a.contextTokens,
            autoCompact: a.autoCompact,
            cliAccess: a.cliAccess,
            approvalsLevel: a.approvalsLevel,
          })
          .from(a)
          .where(
            and(
              eq(a.orgId, orgId),
              eq(a.id, agentId),
              inArray(a.brain, ["claude_code", "codex"]),
              eq(a.cliSession, true),
              isNull(a.operatorHoldAt),
              isNull(a.archivedAt),
              isNull(a.deletedAt),
              isNull(a.brainAccountId),
              sql`not exists (select 1 from ${s} where ${s.orgId} = ${orgId}::uuid and ${s.agentId} = ${agentId}::uuid
            and (${s.conversation} = ${conversation} or ${s.conversation} = ${channelId}))`,
            ),
          );
        if (!agent?.machineId || !agent.ownerUserId) return 0;
        const machineId = agent.machineId;
        if (agent.brain === "codex") return warmCodex({ ...agent, agentId, machineId });
        const status = await deps.hub.status(machineId).catch(() => null);
        if (
          !status ||
          status.orgId !== orgId ||
          status.protocol < FIRST_TURN_PREWARM_PROTOCOL ||
          status.mode === "system" ||
          status.standby ||
          !ownSignInServes({ pairedByUserId: status.pairedByUserId ?? null }, agent.ownerUserId) ||
          !supportsDeferredSystem(status.executors?.claude?.version) ||
          !ownSignInProven(status.executors, "claude_code") ||
          computerBrainUnavailable("claude_code", machineId, status, at)
        )
          return 0;
        const chat = isRightHand(agent);
        const own = { kind: "claude_code" as const, model: brainModelFor("claude_code", agent) };
        const checkFullText = !chat && Boolean(deps.toolsOnDemand) && !isT3CoderAgent(agent);
        const [canPlan, mcpPolicy, hasFullText, smallPlan] = await Promise.all([
          planThinksFor(deps.db, agent, machineId, undefined),
          chat ? Promise.resolve(null) : cliMcpPolicyForTurn(deps.db, orgId, machineId, "claude"),
          checkFullText
            ? fullTextAtHand(deps.db, { orgId, agentId, conversations: [conversation, channelId] }, new Date(at))
            : Promise.resolve(false),
          rightHandOnSmallPlan(deps.db, agent, { kind: own.kind, machineId }),
        ]);
        if (!canPlan || (!chat && mcpPolicy?.enabled)) return 0;
        // As the turn itself will be: the short toolbox only while the agent's full text isn't at hand.
        const readAnswer = checkFullText && !hasFullText;
        // What the turn itself will ask for: the runner keeps an empty process only for the same model, effort and
        // speed, and "Automático" is none of them until it is resolved.
        const auto = autoApplied(agent, own, pinnedPlanChoice(own.kind, smallPlan), "anthropic");
        const model = auto.brainModel ?? own.model;
        const speed = brainSpeedFor(agent, { ...own, model }, { background: false, workId: null }, false);
        const first: FirstTurnPrewarm = {
          mode: chat ? "chat" : "work",
          // A workspace default, independent of anything typed. The real request must match at dispatch.
          ...(readAnswer ? { readAnswer: true } : {}),
          ...(chat ? {} : asksOf(cliApprovalsLevel(agent.approvalsLevel, true, agent.cliAccess))),
          model,
          effort: auto.effort && readAnswer ? READ_ANSWER_EFFORT : (auto.effort ?? brainEffortFor(agent, own.kind)),
          ...(speed ? { speed } : {}),
          ...contextFields(status.protocol, { contextTokens: agent.contextTokens ?? undefined }, "claude_code"),
          ...(agent.autoCompact === false ? { autoCompact: false } : {}),
        };
        const session = reserveFirstTurn(
          deps.db,
          { orgId, channelId, conversation, agentId, userId, machineId },
          at + PREWARM_EVERY_MS,
        );
        void deps.hub
          .call<"brain.prewarm">(machineId, {
            op: "brain.prewarm",
            agent: { id: agentId, handle: agent.handle, name: agent.name },
            session,
            first,
          })
          .catch(() => undefined);
        return 1;
      }
      // The thread's own session first, then the channel's, one per agent.
      const picked = new Map<string, (typeof rows)[number]>();
      for (const row of [...rows].sort(
        (a, b) => Number(b.conversation === conversation) - Number(a.conversation === conversation),
      ))
        if (!picked.has(row.agentId) && picked.size < PREWARM_AGENTS) picked.set(row.agentId, row);
      const results = await Promise.all(
        [...picked.values()].map(async (row) => {
          if (row.brain === "codex") return warmCodex(row);
          const status = await deps.hub.status(row.machineId).catch(() => null);
          if (!status?.online || status.paused || status.protocol < BRAIN_PREWARM_PROTOCOL) return 0;
          // A head start: whatever the computer answers, the turn starts the process itself as before.
          void deps.hub
            .call<"brain.prewarm">(row.machineId, {
              op: "brain.prewarm",
              agent: { id: row.agentId, handle: row.handle },
              session: row.sessionId,
            })
            .catch(() => undefined);
          return 1;
        }),
      );
      let sent = 0;
      for (const n of results) sent += n;
      return sent;
    },
  };
}
