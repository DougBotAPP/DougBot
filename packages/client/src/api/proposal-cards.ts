import type { QueryClient } from "@tanstack/react-query";
import { invalidate, keys } from "./keys";
import type { Proposal } from "./types";

/** Older servers may return the whole list. Keep the card's first occurrence order and all matching rows. */
export function cardRows<T extends { id: string }>(rows: readonly T[], ids: readonly string[]) {
  if (!ids.length || !rows.length) return [];
  if (ids.length === 1) return rows.filter((row) => row.id === ids[0]);
  const groups = new Map<string, T[]>();
  for (const id of ids) groups.set(id, []);
  for (const row of rows) groups.get(row.id)?.push(row);
  const ordered: T[] = [];
  for (const group of groups.values()) for (const row of group) ordered.push(row);
  return ordered;
}

/** One refresh per affected list after all decisions have settled, even for several changes on one agent. */
export function refreshAccepted(qc: QueryClient, orgId: string, decided: Proposal[]) {
  const accepted = decided.filter((p) => p.status === "accepted" && p.target.type !== "org_context");
  if (!accepted.length) return;
  invalidate(qc, keys.agents(orgId), keys.team(orgId));
  const details = new Set<string>();
  const scopes = new Set<string>();
  const memories = new Set<string>();
  for (const { agentId, target } of accepted) {
    if (target.type === "memory") memories.add(agentId);
    else details.add(agentId);
    if (target.type === "agent_access") scopes.add(agentId);
  }
  for (const id of details) invalidate(qc, keys.agentDetail(orgId, id));
  if (memories.size) invalidate(qc, keys.orgMemories(orgId), keys.teamMemories(orgId));
  for (const id of memories) if (id) invalidate(qc, keys.memory(orgId, id));
  for (const id of scopes) invalidate(qc, keys.scopes(orgId, id));
  if (scopes.size) invalidate(qc, keys.access(orgId));
  if (accepted.some((p) => p.target.type === "agent_settings")) invalidate(qc, keys.channels(orgId));
}
