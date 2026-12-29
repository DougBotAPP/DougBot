/**
 * Query operators re-exported so other packages never depend on drizzle-orm
 * directly (two copies of drizzle in node_modules break its types).
 */
export {
  aliasedTable,
  and,
  arrayContained,
  arrayContains,
  arrayOverlaps,
  asc,
  count,
  desc,
  eq,
  exists,
  getTableColumns,
  gt,
  gte,
  ilike,
  inArray,
  isNotNull,
  isNull,
  like,
  lt,
  lte,
  ne,
  not,
  notInArray,
  or,
  type SQL,
  sql,
  sum,
} from "drizzle-orm";
export { unionAll } from "drizzle-orm/pg-core";
export * from "./autovacuum";
export * from "./client";
export * from "./migration-guard";
export * from "./pglite";
export * as schema from "./schema";
export {
  ACCOUNT_RUN_ORIGINS,
  type AccountRunOrigin,
  type AgentBrainChain,
  type AgentBrainChainStep,
  MACHINE_ACCOUNT_ROLES,
  type MachineAccountPolicy,
  type MachineAccountRole,
  type PortalApprovalChannel,
  type PortalCardEventKind,
  type PortalPolicy,
  type StoredContextBrain,
} from "./schema";
export * from "./search-normalization";
export * from "./trace";

/** Escapes `%`, `_`, and `\` for SQL `LIKE` / `ILIKE` patterns. */
export const escapeLike = (value: string) => value.replace(/[\\%_]/g, "\\$&");
