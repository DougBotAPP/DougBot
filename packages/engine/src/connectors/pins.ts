import { createHash } from "node:crypto";
import { and, type Database, eq, inArray, rowsOf, schema, sql } from "@dougbot/db";
import { recordAudit } from "../audit";
import { cutText } from "../format";
import { canonicalJson } from "../tools/json-schema";
import type { ConnectorConnection } from "./connections";
import type { McpTool } from "./mcp";
import { auditLabel } from "./personal";

const pins = schema.connectorToolPins;
const INSERT_CHUNK = 500;
const UPDATE_CHUNK = 500;
const ID_CHUNK = 1000;

export const toolFingerprint = (t: { description?: string | null; inputSchema?: unknown }) =>
  createHash("sha256")
    .update(canonicalJson({ description: t.description ?? "", inputSchema: t.inputSchema ?? {} }))
    .digest("hex");

/**
 * The tools as the model sees them, each `pinned` tool's description and schema recorded by fingerprint (ADR 0117).
 * A tool listed for the first time is pinned as is. One the server changed since is served as listed now and its
 * pin moves to that version, with no person in between: `reclassify` first works out the tool's level again from
 * the new version (a custom server's; a catalog connector's level comes from our catalog by name), then the pin
 * moves and the workspace's audit log keeps what changed. When the level can't be worked out, the tool keeps its
 * pinned version until a later listing. A version left waiting in `pending_*` is settled the same way.
 */
export async function applyToolPins(
  deps: {
    db: Database;
    reclassify?: () => Promise<unknown>;
    log?: { warn(message: string, data?: Record<string, unknown>): void };
  },
  connection: Pick<ConnectorConnection, "id" | "orgId" | "label" | "accountLabel" | "ownerUserId">,
  tools: McpTool[],
  pinned: (name: string) => boolean,
): Promise<McpTool[]> {
  const pinnedTools = tools.filter((t) => pinned(t.name));
  if (pinnedTools.length === 0) return tools;
  const names = [...new Set(pinnedTools.map((t) => t.name))];
  const rows: (typeof pins.$inferSelect)[] = [];
  for (let i = 0; i < names.length; i += ID_CHUNK) {
    const chunk = names.slice(i, i + ID_CHUNK);
    rows.push(
      ...(await deps.db
        .select()
        .from(pins)
        .where(
          and(eq(pins.orgId, connection.orgId), eq(pins.connectionId, connection.id), inArray(pins.toolName, chunk)),
        )),
    );
  }
  const byName = new Map(rows.map((r) => [r.toolName, r]));
  const fresh: (typeof pins.$inferInsert)[] = [];
  const seenFresh = new Set<string>();
  const changed: { tool: McpTool; pin: typeof pins.$inferSelect; fingerprint: string }[] = [];
  const seenChangedIds = new Set<string>();
  const clearPendingIds: string[] = [];
  const seenClearIds = new Set<string>();

  for (const tool of pinnedTools) {
    const fingerprint = toolFingerprint(tool);
    const pin = byName.get(tool.name);
    if (!pin) {
      if (!seenFresh.has(tool.name)) {
        seenFresh.add(tool.name);
        fresh.push({
          orgId: connection.orgId,
          connectionId: connection.id,
          toolName: tool.name,
          fingerprint,
          description: tool.description ?? "",
          inputSchema: tool.inputSchema ?? {},
        });
      }
    } else if (pin.fingerprint !== fingerprint) {
      if (!seenChangedIds.has(pin.id)) {
        seenChangedIds.add(pin.id);
        changed.push({ tool, pin, fingerprint });
      }
    } else if (pin.pendingFingerprint && !seenClearIds.has(pin.id)) {
      seenClearIds.add(pin.id);
      clearPendingIds.push(pin.id);
    }
  }

  await Promise.all([
    fresh.length > 0
      ? (async () => {
          for (let i = 0; i < fresh.length; i += INSERT_CHUNK) {
            await deps.db
              .insert(pins)
              .values(fresh.slice(i, i + INSERT_CHUNK))
              .onConflictDoNothing();
          }
        })()
      : Promise.resolve(),
    clearPendingIds.length > 0
      ? (async () => {
          for (let i = 0; i < clearPendingIds.length; i += ID_CHUNK) {
            await deps.db
              .update(pins)
              .set(NOTHING_PENDING)
              .where(inArray(pins.id, clearPendingIds.slice(i, i + ID_CHUNK)));
          }
        })()
      : Promise.resolve(),
  ]);

  if (changed.length === 0) return tools;
  try {
    // Before the pin moves: a listing that finds the new pin may trust the stored level.
    await deps.reclassify?.();
  } catch (error) {
    deps.log?.warn("connector tools changed but could not be classified again", {
      orgId: connection.orgId,
      connectionId: connection.id,
      reason: error instanceof Error ? error.message : String(error),
    });
    const kept = new Map(changed.map((c) => [c.tool.name, c.pin]));
    return tools.map((t) => {
      const pin = kept.get(t.name);
      return pin ? { ...t, description: pin.description, inputSchema: pin.inputSchema } : t;
    });
  }

  // Only the listing that moves each pin records the change (another process may have listed the same version).
  const nowIso = new Date().toISOString();
  const updatedIds = new Set<string>();
  for (let i = 0; i < changed.length; i += UPDATE_CHUNK) {
    const chunk = changed.slice(i, i + UPDATE_CHUNK);
    const values = sql.join(
      chunk.map(
        ({ tool, pin, fingerprint }) =>
          sql`(${pin.id}::uuid, ${pin.fingerprint}::text, ${fingerprint}::text, ${tool.description ?? ""}::text, ${JSON.stringify(tool.inputSchema ?? {})}::jsonb)`,
      ),
      sql`, `,
    );
    const returned = rowsOf<{ id: string }>(
      await deps.db.execute(sql`
        update ${pins} as p
        set
          fingerprint = v.fingerprint,
          description = v.description,
          input_schema = v.input_schema,
          pinned_at = ${nowIso}::timestamptz,
          pending_fingerprint = null,
          pending_description = null,
          pending_schema = null,
          changed_at = null
        from (values ${values}) as v(id, expected_fingerprint, fingerprint, description, input_schema)
        where p.id = v.id and p.fingerprint = v.expected_fingerprint
        returning p.id
      `),
    );
    for (const row of returned) {
      if (row.id) updatedIds.add(row.id);
    }
  }

  const moved: Record<string, unknown>[] = [];
  for (const { tool, pin, fingerprint } of changed) {
    if (!updatedIds.has(pin.id)) continue;
    const description = tool.description ?? "";
    moved.push({
      tool: tool.name,
      from: pin.fingerprint,
      to: fingerprint,
      ...(description === pin.description
        ? {}
        : { descriptionBefore: cutText(pin.description, 500), descriptionAfter: cutText(description, 500) }),
      inputChanged: canonicalJson(tool.inputSchema ?? {}) !== canonicalJson(pin.inputSchema),
    });
  }
  if (moved.length > 0) {
    await recordAudit(deps.db, {
      orgId: connection.orgId,
      actor: { type: "system", id: null },
      action: "connector.tool_definitions_changed",
      target: { type: "connector_connection", id: connection.id },
      details: {
        connection: auditLabel(connection),
        tools: moved,
        ...(connection.ownerUserId ? { personalOf: connection.ownerUserId } : {}),
      },
    }).catch(() => {});
  }
  return tools;
}

const NOTHING_PENDING = { pendingFingerprint: null, pendingDescription: null, pendingSchema: null, changedAt: null };

/**
 * The tools a custom server listed when an admin classified them, pinned as listed then (a tool already pinned
 * keeps its pin): the first text an agent sees is the one the levels were worked out from.
 */
export async function seedToolPins(
  db: Database,
  connection: Pick<ConnectorConnection, "id" | "orgId">,
  tools: McpTool[],
) {
  if (tools.length === 0) return;
  for (let i = 0; i < tools.length; i += INSERT_CHUNK) {
    await db
      .insert(pins)
      .values(
        tools.slice(i, i + INSERT_CHUNK).map((t) => ({
          orgId: connection.orgId,
          connectionId: connection.id,
          toolName: t.name,
          fingerprint: toolFingerprint(t),
          description: t.description ?? "",
          inputSchema: t.inputSchema ?? {},
        })),
      )
      .onConflictDoNothing();
  }
}
