import type { AuditQuery } from "./types";

/** Shared by the paged list and the synchronous download link. Only the list can unfold an operation. */
export const auditFilters = (query: AuditQuery) => ({
  actorType: query.actorType,
  actorId: query.actorId,
  via: query.via,
  outcome: query.outcome?.length ? query.outcome.join(",") : undefined,
  waiting: query.waiting ? "true" : undefined,
  kind: query.kind,
  q: query.q?.trim() || undefined,
  from: query.from,
  to: query.to,
  guardrailsOnly: query.guardrailsOnly ? "true" : undefined,
  configOnly: query.configOnly ? "true" : undefined,
});
