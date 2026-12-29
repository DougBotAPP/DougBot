import {
  createDatabaseConnection,
  type DatabaseDeps,
  getAgentDatabases,
  listDatabaseConnections,
  listDatabaseTables,
  listServerDatabases,
  revokeDatabaseConnection,
  setAgentDatabase,
  updateDatabaseConnection,
} from "@dougbot/engine";
import { z } from "@hono/zod-openapi";
import {
  type AppDeps,
  body,
  described,
  errors,
  json,
  OrgParams,
  objectBody,
  organizationRoutes,
  returns,
  scalar,
} from "./context";

const tags = ["Databases"];

const DbTestError = z
  .enum(["auth", "unreachable", "blocked_host", "tls", "no_databases", "unknown"])
  .openapi("DatabaseTestError");
const DbAction = z.enum(["list_tables", "describe_table", "query"]).openapi("DatabaseAction");
const DbProvider = z.enum(["supabase", "neon", "railway", "rds", "render", "other"]).openapi("DatabaseProvider");

const DatabaseConnection = z
  .object({
    id: scalar.uuid,
    label: scalar.text,
    provider: DbProvider,
    host: scalar.text,
    port: scalar.number,
    database: described.text("On a whole server, the sample database the rules' tables come from."),
    wholeServer: described.boolean("Agents read every database of the server, one per call."),
    databasePrefix: scalar.nullableText,
    databaseCount: described.nullableNumber(
      "Whole server: how many databases agents see, when read in the last minutes.",
    ),
    username: scalar.text,
    sslmode: z.enum(["require", "disable"]),
    status: z.enum(["active", "needs_reconnect"]),
    lastError: scalar.nullableText,
    canWrite: scalar.boolean,
    createdAt: scalar.text,
    offActions: z.array(DbAction),
    suggestedHidden: z.array(scalar.text),
    agents: z.array(z.object({ agentId: scalar.uuid })),
  })
  .openapi("DatabaseConnection");

const DatabaseTable = z
  .object({ schema: scalar.text, name: scalar.text, kind: scalar.text, rowsEstimate: scalar.number })
  .openapi("DatabaseTable");

const DatabasePolicy = z
  .object({
    tables: z.array(z.string().max(130)).max(500),
    hiddenColumns: z.array(z.string().max(200)).max(500),
    dailyQueryCap: z.number().int().min(1).max(100_000).nullable(),
    timeoutSeconds: z.number().int().min(1).max(60),
    databases: z
      .array(z.string().min(1).max(63))
      .max(2000)
      .optional()
      .openapi({ description: "Whole-server connections: the only databases the agent reads; absent = every one." }),
  })
  .openapi("DatabasePolicy");

const AgentDatabase = z
  .object({ connectionId: scalar.uuid, level: z.enum(["none", "read"]), policy: DatabasePolicy })
  .openapi("AgentDatabase");

const ConnectionInput = z.object({
  label: z.string().max(80).optional(),
  provider: DbProvider.optional(),
  url: z.string().max(2000).optional(),
  host: z.string().max(253).optional(),
  port: z.number().int().min(1).max(65535).optional(),
  database: z.string().max(63).optional(),
  username: z.string().max(63).optional(),
  password: z.string().min(1).max(500).optional(),
  sslmode: z.enum(["require", "disable"]).optional(),
  wholeServer: scalar.optionalBoolean,
  databasePrefix: z.string().max(63).optional(),
});

const testFailed = { 422: json(z.object({ error: DbTestError }), "The connection test failed") };
const ConnectionParams = OrgParams.extend({ connectionId: scalar.uuid });

/**
 * People's Postgres databases for agents (ADR 0039): the org connects a
 * database once (tested, password sealed); each agent gets "read" and its
 * rules (tables, hidden columns, daily cap, time limit) per database.
 */
export function databaseRoutes(deps: AppDeps) {
  const { db, adapters } = deps;
  const { app, workspace } = organizationRoutes(deps, tags);
  const dbDeps: DatabaseDeps = {
    db,
    keyWrappers: [adapters.keyWrapper, ...adapters.legacyKeyWrappers],
    databases: adapters.databases,
    resolveHost: deps.extras?.resolveHost,
  };

  workspace.get(
    "/databases",
    {
      summary: "Connected databases and which agents read them (no passwords)",
      responses: returns.object({ connections: z.array(DatabaseConnection) }),
    },
    async (c, { orgId }, userId) => {
      const connections = await listDatabaseConnections(db, userId, orgId);
      return c.json({ connections }, 200);
    },
  );

  workspace.post(
    "/databases",
    {
      summary: "Connect a Postgres database (admins); tested before saving",
      description:
        "Give `url` (postgres://user:password@host:5432/database) or the fields; fields win. 409 when databases are off on this server.",
      body: body(ConnectionInput),
      responses: { 201: json(z.object({ connection: DatabaseConnection }), "Connected"), ...testFailed, ...errors },
    },
    async (c, { orgId }, userId) => {
      const r = await createDatabaseConnection(dbDeps, userId, orgId, c.req.valid("json"));
      if (!r.ok) return c.json({ error: r.error }, 422);
      return c.json({ connection: r.connection }, 201);
    },
  );

  workspace.patch(
    "/databases/{connectionId}",
    {
      summary:
        "Rename a database, turn its tools on or off for every agent, or reconnect it with a new address or password (tested first) (admins)",
      params: ConnectionParams,
      body: body(ConnectionInput.extend({ offActions: z.array(DbAction).max(3).optional() })),
      responses: { 200: json(z.object({ connection: DatabaseConnection })), ...testFailed, ...errors },
    },
    async (c, { orgId, connectionId }, userId) => {
      const r = await updateDatabaseConnection(dbDeps, userId, orgId, connectionId, c.req.valid("json"));
      if (!r.ok) return c.json({ error: r.error }, 422);
      return c.json({ connection: r.connection }, 200);
    },
  );

  workspace.delete(
    "/databases/{connectionId}",
    {
      summary: "Disconnect a database (agents lose access; the password is forgotten) (admins)",
      params: ConnectionParams,
      responses: returns.done,
    },
    async (c, { orgId, connectionId }, userId) => {
      await revokeDatabaseConnection(dbDeps, userId, orgId, connectionId);
      return c.body(null, 204);
    },
  );

  workspace.get(
    "/databases/{connectionId}/tables",
    {
      summary: "A database's tables (for limiting an agent to some of them) (admins)",
      description: "On a whole server, `database` picks one of its databases (default: the sample).",
      params: ConnectionParams,
      query: z.object({ database: z.string().min(1).max(63).optional() }),
      responses: returns.object({ tables: z.array(DatabaseTable) }),
    },
    async (c, { orgId, connectionId }, userId) => {
      const { database } = c.req.valid("query");
      const tables = await listDatabaseTables(dbDeps, userId, orgId, connectionId, database);
      return c.json({ tables }, 200);
    },
  );

  workspace.get(
    "/databases/{connectionId}/databases",
    {
      summary: "The databases of a whole-server connection (admins); `refresh=1` reads the list again",
      params: ConnectionParams,
      query: z.object({ refresh: z.enum(["0", "1"]).optional() }),
      responses: returns.object({ databases: z.array(scalar.text) }),
    },
    async (c, { orgId, connectionId }, userId) => {
      const refresh = c.req.valid("query").refresh === "1";
      const databases = await listServerDatabases(dbDeps, userId, orgId, connectionId, { refresh });
      return c.json({ databases }, 200);
    },
  );

  // ── Agents' access ─────────────────────────────────────────────────────────
  const AgentParams = OrgParams.extend({ agentId: scalar.uuid });
  workspace.get(
    "/agents/{agentId}/databases",
    {
      summary: "What an agent may read in each connected database",
      params: AgentParams,
      responses: returns.object({ databases: z.array(AgentDatabase) }),
    },
    async (c, { orgId, agentId }, userId) =>
      c.json({ databases: await getAgentDatabases(db, userId, orgId, agentId) }, 200),
  );

  workspace.put(
    "/agents/{agentId}/databases/{connectionId}",
    {
      summary: "Set an agent's access to a database: read or not, and its rules (admins)",
      description:
        'Tables are `schema.table` and hidden columns `schema.table.column` (`public` when no schema), written as SQL: names with capitals, spaces, dots or symbols in double quotes (`dbo.customers."Tax ID"`).',
      params: AgentParams.extend({ connectionId: scalar.uuid }),
      body: objectBody({ level: z.enum(["none", "read"]), policy: DatabasePolicy }),
      responses: returns.ok(AgentDatabase),
    },
    async (c, { orgId, agentId, connectionId }, userId) => {
      const r = await setAgentDatabase(db, userId, orgId, agentId, connectionId, c.req.valid("json"));
      return c.json(r, 200);
    },
  );

  return app;
}
