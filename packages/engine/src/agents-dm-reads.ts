import { and, type Executor, eq, inArray, schema, sql } from "@dougbot/db";
import { feedingBrief, messageRoot, type RunAuthority, runAuthorityById } from "./authority";
import { isAgentOnlyDm } from "./dms";
import { routineCreatorOf } from "./requester";
import { isRoutineRoomKey } from "./routine-brief";

const { agentRuns, channels, messages } = schema;

/**
 * Whom a run in the agents' DM works for, as its reads there are keyed: the person behind it, else the creator of
 * the routine it runs for (`routine:<id>`: never their own person, so a routine's work and its creator's
 * consultations stay apart), else null (nobody).
 */
export const readerOf = (authority: RunAuthority): string | null => {
  if (authority.personId) return authority.personId;
  const creator = routineCreatorOf(authority);
  return creator ? `routine:${creator}` : null;
};

/** `readerOf` for the run that made a message (`messageRoot`). */
export async function readerOfMessage(db: Executor, orgId: string, messageId: string): Promise<string | null> {
  const root = await messageRoot(db, orgId, messageId);
  if (root.kind === "person") return root.personId;
  if (root.kind === "agent" || root.kind === "app") return null;
  const creator = (await feedingBrief(db, orgId, root))?.creatorUserId;
  return creator ? `routine:${creator}` : null;
}

/** `readerOf` by run id; null without a run. */
export const readerOfRun = async (db: Executor, orgId: string, runId: string | null | undefined) =>
  runId ? readerOf(await runAuthorityById(db, orgId, runId)) : null;

/** Summaries keep only their last 200 source ids (`summaries.ts`), so one this long may cover more than it names. */
const SUMMARY_SOURCES_KEPT = 200;

/**
 * What a run in the agents' DM may read of that DM (ADR 0053 §9, ADR doug-0196). Every person's consultations between
 * two agents land in the one DM, so explicit reads there (search hits, memories, summaries, past steps, files) keep
 * only what was made for the same reader as the run (`readerOf`), as its history does (`forSamePerson` in `context.ts`);
 * a null reader matches only what nobody is behind. When the caller runs inside an isolated delegation thread
 * (`meta.delegationThread`), reads in that DM are also restricted to messages and runs of that delegation thread.
 * Null when `channelId` is not an agents' DM (a routine's room has its own rule). `readerOfCaller` is asked only for
 * an agents' DM.
 */
export async function agentsDmReads(
  db: Executor,
  orgId: string,
  channelId: string,
  readerOfCaller: () => Promise<string | null>,
  options: { threadRootId?: string | null; runId?: string | null } = {},
) {
  const [channel] = await db
    .select({ kind: channels.kind, dmKey: channels.dmKey })
    .from(channels)
    .where(and(eq(channels.orgId, orgId), eq(channels.id, channelId)));
  if (!channel || !isAgentOnlyDm(channel) || isRoutineRoomKey(channel.dmKey)) return null;
  const reader = await readerOfCaller().catch(() => null);
  let candidateRootId = options.threadRootId ?? null;
  if (!candidateRootId && options.runId) {
    const [callerRun] = await db
      .select({ channelId: agentRuns.channelId, threadRootId: agentRuns.threadRootId })
      .from(agentRuns)
      .where(and(eq(agentRuns.orgId, orgId), eq(agentRuns.id, options.runId)))
      .limit(1);
    if (callerRun?.channelId === channelId) candidateRootId = callerRun.threadRootId;
  }
  let scopedThreadRootId: string | null = null;
  if (candidateRootId) {
    const [root] = await db
      .select({ id: messages.id })
      .from(messages)
      .where(
        and(
          eq(messages.orgId, orgId),
          eq(messages.channelId, channelId),
          eq(messages.id, candidateRootId),
          sql`${messages.meta}->>'delegationThread' = 'true'`,
        ),
      )
      .limit(1);
    if (root) scopedThreadRootId = root.id;
  }
  const people = new Map<string, Promise<string | null>>();
  const personOf = (messageId: string) => {
    let found = people.get(messageId);
    if (!found) {
      found = readerOfMessage(db, orgId, messageId);
      people.set(messageId, found);
    }
    return found;
  };
  const runs = new Map<string, Promise<string | null>>();
  const runScopes = new Map<string, Promise<{ channelId: string; threadRootId: string } | null>>();
  const ofRun = async (runId: string) => {
    if (scopedThreadRootId) {
      let info = runScopes.get(runId);
      if (!info) {
        info = db
          .select({ channelId: agentRuns.channelId, threadRootId: agentRuns.threadRootId })
          .from(agentRuns)
          .where(and(eq(agentRuns.orgId, orgId), eq(agentRuns.id, runId)))
          .limit(1)
          .then((r) => r[0] ?? null);
        runScopes.set(runId, info);
      }
      const target = await info;
      if (target && target.channelId === channelId && target.threadRootId !== scopedThreadRootId) return false;
    }
    let found = runs.get(runId);
    if (!found) {
      found = readerOfRun(db, orgId, runId);
      runs.set(runId, found);
    }
    return (await found) === reader;
  };
  /** Every message exists, belongs to this delegation thread (when scoped), and was made for the same person. */
  const ofMessages = async (ids: string[]) => {
    const unique = [...new Set(ids)];
    if (unique.length === 0) return false;
    const found = await db
      .select({ id: messages.id, channelId: messages.channelId, threadId: messages.threadId })
      .from(messages)
      .where(and(eq(messages.orgId, orgId), inArray(messages.id, unique)));
    if (found.length !== unique.length) return false;
    if (scopedThreadRootId) {
      for (const m of found) {
        if (m.channelId === channelId && m.id !== scopedThreadRootId && m.threadId !== scopedThreadRootId) {
          return false;
        }
      }
    }
    return (await Promise.all(unique.map(personOf))).every((p) => p === reader);
  };
  return {
    channelId,
    threadRootId: scopedThreadRootId,
    ofMessages,
    /**
     * A memory or summary from this DM only when every message it came from was; one from elsewhere passes. A
     * summary that may cover more messages than it names (a period's, a capped thread's) never does.
     */
    item: (item: { kind: string; channelIds: string[]; sourceIds: string[] }) => {
      if (!item.channelIds.includes(channelId)) return Promise.resolve(true);
      if (
        item.kind === "period_summary" ||
        (item.kind === "thread_summary" && item.sourceIds.length >= SUMMARY_SOURCES_KEPT)
      )
        return Promise.resolve(false);
      return ofMessages(item.sourceIds);
    },
    ofRun,
  };
}

export type AgentsDmReads = NonNullable<Awaited<ReturnType<typeof agentsDmReads>>>;
