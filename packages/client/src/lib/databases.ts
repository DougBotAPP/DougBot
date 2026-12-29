/**
 * Databases for agents (ADR 0039): the rules the screens share. DOM-free.
 */
import { identPath, parseIdentPath } from "@dougbot/tokens/database-identifiers";
import type { TFunction } from "i18next";
import { ApiError } from "../api/http";
import type {
  DatabaseActionName,
  DatabaseConnectError,
  DatabaseConnection,
  DatabasePolicy,
  DatabaseProvider,
  ToolDecision,
} from "../api/types";
import type { ReviewTool } from "./tool-review";

export * from "@dougbot/tokens/database-identifiers";

/** PostgreSQL's own elephant (`apps/web/public/brands/README.md`), for the product, never for databases in general. */
export const POSTGRES_MARK = "/brands/postgresql.svg";

/** "Onde fica o banco", in the order the connect step offers them. */
export const DATABASE_PROVIDERS: DatabaseProvider[] = ["supabase", "neon", "railway", "rds", "render", "other"];

/** Where each provider shows the address (for the "Abrir" link); null = nothing to link. */
export const DATABASE_PROVIDER_URLS: Record<DatabaseProvider, string | null> = {
  supabase: "https://supabase.com/dashboard/project/_/settings/database",
  neon: "https://console.neon.tech",
  railway: "https://railway.com/dashboard",
  rds: "https://console.aws.amazon.com/rds/home",
  render: "https://dashboard.render.com",
  other: null,
};

export const DATABASE_ERRORS: DatabaseConnectError[] = [
  "auth",
  "unreachable",
  "blocked_host",
  "tls",
  "no_databases",
  "unknown",
];

/** The error code of a failed connect or reconnect (`422 { error }`); anything else is `unknown`. */
export function databaseErrorOf(error: unknown): DatabaseConnectError {
  if (error instanceof ApiError) {
    const code = error.code as DatabaseConnectError;
    if (DATABASE_ERRORS.includes(code)) return code;
  }
  return "unknown";
}

/**
 * A user that can only read, to paste in the provider's SQL editor (the password is the person's to choose).
 * `wholeServer`: every database of the server, through the `pg_read_all_data` role (Postgres 14 or newer).
 */
export function readOnlyRoleSql(database: string, options: { wholeServer?: boolean } = {}) {
  if (options.wholeServer)
    return [
      "create role dougbot_leitura login password 'troque-esta-senha';",
      "grant pg_read_all_data to dougbot_leitura;",
    ].join("\n");
  const db = /^[a-z_][a-z0-9_$]*$/i.test(database) ? database : `"${database.replace(/"/g, '""')}"`;
  return [
    "create role dougbot_leitura login password 'troque-esta-senha';",
    `grant connect on database ${db} to dougbot_leitura;`,
    "grant usage on schema public to dougbot_leitura;",
    "grant select on all tables in schema public to dougbot_leitura;",
    "alter default privileges in schema public grant select on tables to dougbot_leitura;",
  ].join("\n");
}

/** The database name at the end of a `postgres://` address, if it has one. */
export const databaseNameOf = (url: string) =>
  /\/([^/?]+)(\?|$)/.exec(url.trim().replace(/^postgres(ql)?:\/\/[^/]+/, ""))?.[1] ?? "";

/** `postgres://…` looks complete enough to try (the server says exactly what's wrong). */
export const isDatabaseUrl = (value: string) => /^postgres(ql)?:\/\/[^/\s]+/.test(value.trim());

/**
 * Saving `next` may let agents read databases `current` didn't: one database becomes the whole server, or the
 * prefix is dropped or changed to one that isn't a longer version of the old one.
 */
export function widensDatabaseScope(
  current: Pick<DatabaseConnection, "wholeServer" | "databasePrefix">,
  next: { wholeServer: boolean; databasePrefix: string },
) {
  if (!next.wholeServer) return false;
  return !current.wholeServer || !next.databasePrefix.trim().startsWith(current.databasePrefix ?? "");
}

/**
 * How many agents with a grant on a connection can use it: an archived agent keeps its grant but reads nothing. `team`
 * is the workspace's active agents; until it loads every grant counts, so a question about them is never skipped.
 */
export function activeGrantCount(
  connection: Pick<DatabaseConnection, "agents"> | null | undefined,
  team: { id: string }[] | undefined,
): number {
  const agents = connection?.agents;
  if (!agents || agents.length === 0) return 0;
  if (!team) return agents.length;
  if (team.length === 0) return 0;
  const teamIds = new Set<string>();
  for (let i = 0; i < team.length; i++) teamIds.add((team[i] as { id: string }).id);
  let count = 0;
  for (let i = 0; i < agents.length; i++) {
    if (teamIds.has((agents[i] as { agentId: string }).agentId)) count++;
  }
  return count;
}

/** A new agent's rules for a database: every table, the sensitive columns found when connecting hidden. */
export const defaultDatabasePolicy = (connection?: Pick<DatabaseConnection, "suggestedHidden">): DatabasePolicy => ({
  tables: [],
  hiddenColumns: [...(connection?.suggestedHidden ?? [])],
  dailyQueryCap: null,
  timeoutSeconds: 15,
});

/** The time limits people can pick, in seconds. */
export const DATABASE_TIMEOUTS = [15, 30, 60] as const;

/** `table.column` or `schema.table.column` (quoted where needed), as the rules store them; null if it isn't one. */
export function hiddenColumnOf(value: string): string | null {
  const parts = parseIdentPath(value, 3);
  return parts && identPath(parts);
}

/** Typed text → the columns in it (split on commas, spaces, semicolons outside "quoted names"). */
export function splitColumns(text: string): { valid: string[]; invalid: string[] } {
  const parts = (text.match(/(?:"(?:[^"]|"")*"?|[^\s,;"])+/g) ?? []).map((p) => p.trim()).filter(Boolean);
  const valid: string[] = [];
  const invalid: string[] = [];
  for (const p of parts) {
    const c = hiddenColumnOf(p);
    if (c) valid.push(c);
    else invalid.push(p);
  }
  return { valid, invalid };
}

/** Typed text → database names (split on commas, spaces, semicolons; at most 63 characters each). */
export function splitDatabaseNames(text: string): { valid: string[]; invalid: string[] } {
  const valid: string[] = [];
  const invalid: string[] = [];
  const parts = text.split(/[\s,;]+/);
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i] as string;
    if (!p) continue;
    if (p.length <= 63) valid.push(p);
    else invalid.push(p);
  }
  return { valid, invalid };
}

/** How many rules narrow what the agent reads (the "Regras" summary). */
export const databaseRulesCount = (p: DatabasePolicy) =>
  [
    (p.databases?.length ?? 0) > 0,
    p.tables.length > 0,
    p.hiddenColumns.length > 0,
    p.dailyQueryCap !== null,
    p.timeoutSeconds !== 15,
  ].filter(Boolean).length;

const ACTIONS: DatabaseActionName[] = ["list_tables", "describe_table", "query"];

/** A database's tools as the standard tool review shows them: each only reads (Consulta · Desligada). */
export function databaseReviewTools(t: TFunction, connection: Pick<DatabaseConnection, "offActions">): ReviewTool[] {
  return ACTIONS.map((name) => {
    const label = t(`database.action.${name}.name`);
    const level: ToolDecision = connection.offActions.includes(name) ? "off" : "read";
    return {
      name,
      label,
      description: t(`database.action.${name}.text`),
      subject: "database",
      level,
      suggested: "read",
      reason: null,
      sensitive: false,
      pending: false,
      savedLabel: label,
      levels: ["read", "off"],
    };
  });
}

/** The tools the review turned off. */
export function databaseOffActions(tools: ReviewTool[], levels: Record<string, ToolDecision>) {
  return tools.filter((tool) => (levels[tool.name] ?? tool.level) === "off").map((t) => t.name as DatabaseActionName);
}
