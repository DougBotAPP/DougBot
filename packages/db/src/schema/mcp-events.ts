import { boolean, index, integer, jsonb, pgTable, text } from "drizzle-orm/pg-core";
import { appGrants } from "./apps";
import { users } from "./auth";
import { cascadeText, cascadeUuid, timestampNow, timestamptz, uuidV7PrimaryKey } from "./columns";
import { connectorConnections } from "./connectors";
import { organizations } from "./tenancy";
import { routines } from "./work";

/**
 * MCP events (docs/adr/doug-0159-mcp-events.md). Both tables are made by `EXTRA_COLUMNS`
 * (`packages/db/src/client.ts`), not by a numbered migration.
 */

/** Which notifications of a connected MCP server start a routine, matched as `filter` says. */
export interface McpEventFilter {
  /** Each a path into the notification's `params` ("uri", "data.level") and the value it must equal. */
  equals?: Record<string, string | number | boolean | null>;
  /** Each a path and a piece of text its value must hold (case-insensitive). */
  contains?: Record<string, string>;
}

/**
 * A routine listening to a connected MCP server (an `mcp.event` routine): the notifications of `method` (`*`, a
 * family like `notifications/*`, or one exact method), optionally about one `resource_uri` (subscribed with
 * `resources/subscribe` on connect), filtered by `filter`. A server that keeps no stream open is polled instead:
 * `poll_tool`, a tool of the connection that only reads, every `poll_interval_seconds`, its answer compared with
 * `poll_cursor`. One server's stream is held by one replica at a time (`lease_owner` until `lease_until`).
 */
export const mcpEventSubscriptions = pgTable(
  "mcp_event_subscriptions",
  {
    id: uuidV7PrimaryKey(),
    orgId: cascadeUuid(() => organizations.id),
    connectionId: cascadeUuid(() => connectorConnections.id),
    routineId: cascadeUuid(() => routines.id),
    method: text().notNull().default("*"),
    resourceUri: text(),
    filter: jsonb().$type<McpEventFilter>(),
    pollTool: text(),
    pollIntervalSeconds: integer(),
    pollCursor: text(),
    /** When the poll runs next (a subscription with a `poll_tool`). */
    pollDueAt: timestamptz(),
    active: boolean().notNull().default(true),
    /** The last SSE event id the stream read, sent back as `Last-Event-ID` on a reconnect. */
    lastEventId: text(),
    leaseOwner: text(),
    leaseUntil: timestamptz(),
    lastConnectedAt: timestamptz(),
    lastEventAt: timestamptz(),
    /** Our own words for why the stream or the poll failed last; cleared when it works again. */
    lastError: text(),
    createdAt: timestampNow(),
    updatedAt: timestampNow(),
  },
  (t) => [index().on(t.orgId, t.routineId), index().on(t.connectionId, t.active)],
);

/**
 * A stateful session of an AI app on this server's `/mcp` (ADR 0119 + doug-0159): opened by `initialize` from a
 * client that takes event streams, it holds the resources the app subscribed to and the last event id it read on its
 * `GET /mcp` stream. Only the grant and person that opened it can use it; it ends at `expires_at` (moved on each use)
 * or on `DELETE /mcp`.
 */
export const mcpSessions = pgTable(
  "mcp_sessions",
  {
    id: text().primaryKey(),
    orgId: cascadeUuid(() => organizations.id),
    grantId: cascadeUuid(() => appGrants.id),
    userId: cascadeText(() => users.id),
    scopes: jsonb().$type<string[]>().notNull().default([]),
    subscribedUris: jsonb().$type<string[]>().notNull().default([]),
    lastEventId: text(),
    expiresAt: timestamptz().notNull(),
    createdAt: timestampNow(),
  },
  (t) => [index().on(t.grantId), index().on(t.expiresAt)],
);
