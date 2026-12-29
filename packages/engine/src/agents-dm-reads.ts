import { and, type Executor, eq, inArray, isNull, schema } from "@dougbot/db";
import { feedingBrief, knownMessageRoot, knownRunAuthority, loadRunHeader, type RunAuthority, UUID } from "./authority";
import { batchById } from "./batch-by-id";
import { getChannelCached } from "./channel-cache";
import { SUMMARY_SOURCES_KEPT } from "./context/summaries";
import { isAgentOnlyDm } from "./dms";
import { routineCreatorOf } from "./requester";
import { isRoutineRoomKey } from "./routine-brief";

const { messages } = schema;

// A person may have any text ID. Keep routine creators in a distinct type.
// null means genuinely unattended, undefined means the reader could not be established.
type Reader = string | { creator: string } | null | undefined;
const routineReader = (id: string | null | undefined) => (id ? { creator: id } : undefined);

export function sameReader(a: Reader, b: Reader) {
  return (
    a !== undefined &&
    (a === b || (typeof a === "object" && a !== null && typeof b === "object" && a.creator === b?.creator))
  );
}

export function readerOf(authority: RunAuthority): Reader {
  if (authority.kind === "person") return authority.personId;
  return authority.kind === "routine" || authority.reason === "routine" || authority.reason === "routine_report"
    ? routineReader(routineCreatorOf(authority))
    : null;
}

export async function readerOfMessage(db: Executor, orgId: string, messageId: string): Promise<Reader> {
  const root = await knownMessageRoot(db, orgId, messageId);
  if (!root) return undefined;
  if (root.kind === "person") return root.personId;
  if (root.kind === "routine" || root.kind === "routine_report")
    return routineReader((await feedingBrief(db, orgId, root))?.creatorUserId);
  return null;
}

export async function readerOfRun(db: Executor, orgId: string, runId: string | null | undefined): Promise<Reader> {
  if (!runId) return null;
  const authority = await knownRunAuthority(db, await loadRunHeader(db, orgId, runId));
  return authority ? readerOf(authority) : undefined;
}

// Recheck existence and deletion on each page. Only simultaneous requests share this snapshot.
const sources = batchById(async (db, orgId, _key, ids: string[]) => {
  const rows = await db
    .select({ id: messages.id, channel: messages.channelId })
    .from(messages)
    .where(and(eq(messages.orgId, orgId), isNull(messages.deletedAt), inArray(messages.id, [...new Set(ids)])));
  return new Map(
    await Promise.all(
      rows.map(
        async (row) => [row.id, { channel: row.channel, reader: await readerOfMessage(db, orgId, row.id) }] as const,
      ),
    ),
  );
});

export async function agentRoom(db: Executor, orgId: string, channelId: string) {
  const channel = await getChannelCached(db, orgId, channelId);
  return channel && isAgentOnlyDm(channel) ? channel : null;
}

/**
 * What a run in the agents' DM may read of that DM (ADR 0053 §9). Every person's consultations between two agents
 * land in the one DM, so explicit reads there (search hits, memories, summaries, past steps, files) keep only what
 * was made for the same reader as the run (`readerOf`), as its history does (`forSamePerson` in `context.ts`); a null
 * reader matches only what nobody is behind. Null when `channelId` is not an agents' DM (a routine's room has its own
 * rule). `readerOfCaller` is asked only for an agents' DM.
 */
export async function agentsDmReads(
  db: Executor,
  orgId: string,
  channelId: string,
  readerOfCaller: () => Promise<Reader>,
  room?: { dmKey: string | null } | null,
) {
  const channel = room === undefined ? await agentRoom(db, orgId, channelId) : room;
  if (!channel || isRoutineRoomKey(channel.dmKey)) return null;
  const reader = await readerOfCaller().catch(() => undefined);
  const ofMessages = async (ids: string[], places: string[] = [channelId]) => {
    if (reader === undefined || !ids.length || !ids.every((id) => typeof id === "string" && UUID.test(id)))
      return false;
    const unique = [...new Set(ids.map((id) => id.toLowerCase()))];
    const current = await sources(db, orgId, "", ...unique);
    return unique.every((id) => {
      const row = current.get(id);
      return !!row && places.includes(row.channel) && sameReader(row.reader, reader);
    });
  };
  return {
    orgId,
    channelId,
    ofMessages: (ids: string[]) => ofMessages(ids),
    ofRun: async (id: string) => !!id && reader !== undefined && sameReader(await readerOfRun(db, orgId, id), reader),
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
      return ofMessages(item.sourceIds, item.channelIds);
    },
  };
}

export type AgentsDmReads = NonNullable<Awaited<ReturnType<typeof agentsDmReads>>>;
