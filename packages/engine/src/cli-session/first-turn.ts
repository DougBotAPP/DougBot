import type { Executor } from "@dougbot/db";

// These ids have no history and convey no authority. The real turn still selects and authorizes its own machine,
// account and conversation. A different replica, an expired hint or a second turn simply picks a normal new id.
interface Address {
  orgId: string;
  channelId: string;
  conversation: string;
  agentId: string;
  userId: string;
  machineId: string;
  brain?: string;
}

const pending = new WeakMap<Executor, Map<string, { id: string; until: number }>>();
const keyOf = (a: Address) =>
  JSON.stringify([a.orgId, a.channelId, a.conversation, a.agentId, a.userId, a.machineId, a.brain ?? "claude_code"]);

export function reserveFirstTurn(db: Executor, address: Address, until: number) {
  let entries = pending.get(db);
  if (!entries) {
    entries = new Map();
    pending.set(db, entries);
  }
  const key = keyOf(address);
  const id = crypto.randomUUID();
  entries.delete(key);
  entries.set(key, { id, until });
  for (const old of entries.keys()) {
    if (entries.size <= 2000) break;
    entries.delete(old);
  }
  return id;
}

export function takeFirstTurn(db: Executor, address: Address, now: number): string | undefined {
  const entries = pending.get(db);
  if (!entries) return;
  const key = keyOf(address);
  const entry = entries.get(key);
  if (!entry) return;
  entries.delete(key);
  return entry.until > now ? entry.id : undefined;
}
