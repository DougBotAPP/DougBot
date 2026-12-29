import type { Channel, DirectMessage, Machine, QueueWhere } from "@dougbot/client";
import type { QueuePlace } from "@dougbot/client/lib/computer-queue";
import { dmOfChannel } from "@dougbot/client/lib/dm-tabs";

/**
 * A shared computer's line on the phone (ADR 0032, "Calm waits"): which computer a conversation's agents share and
 * where a turn answers as this person knows the conversation. The rest comes from the shared `computer-queue` lib,
 * as on the web.
 */

/** The computer the first of these agents thinks on: a Cloud workspace has one, shared by all of them. */
export function machineOfAgents(
  machines: readonly Pick<Machine, "id" | "agents">[] | undefined,
  agentIds: readonly string[],
): string | null {
  if (!machines || machines.length === 0 || agentIds.length === 0) return null;
  if (agentIds.length === 1) {
    const target = agentIds[0];
    for (const m of machines) {
      for (const a of m.agents) {
        if (a.id === target) return m.id;
      }
    }
    return null;
  }
  // Primary precedence: earliest index in `agentIds`. Secondary precedence: first machine in `machines`.
  const rank = new Map<string, number>();
  for (let i = 0; i < agentIds.length; i++) {
    const id = agentIds[i];
    if (id !== undefined && !rank.has(id)) rank.set(id, i);
  }
  let bestRank = Number.POSITIVE_INFINITY;
  let bestMachine: string | null = null;
  for (const m of machines) {
    for (const a of m.agents) {
      const r = rank.get(a.id);
      if (r !== undefined && r < bestRank) {
        bestRank = r;
        bestMachine = m.id;
        if (r === 0) return bestMachine;
      }
    }
  }
  return bestMachine;
}

/**
 * Where a turn answers: agents' private conversation for who may see that work, one of my DMs, a channel I can see
 * (or a thread in it), else a private conversation.
 */
export function queuePlace(
  where: QueueWhere,
  channels: readonly Pick<Channel, "id" | "name" | "visibility" | "isMember">[] | undefined,
  dms: readonly Pick<DirectMessage, "channelId" | "tabs">[] | undefined,
): QueuePlace {
  if (where.agents) return { kind: "agents" };
  if (where.channelId && dmOfChannel(dms, where.channelId)) return { kind: "dm", mine: true };
  const ch = channels?.find((c) => c.id === where.channelId);
  if (!ch || (ch.visibility === "private" && !ch.isMember)) return { kind: "hidden" };
  return { kind: "channel", name: ch.name, thread: where.threadId !== null };
}
